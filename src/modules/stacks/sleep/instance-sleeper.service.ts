import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { V1Pod } from '@kubernetes/client-node';
import { setTimeout as delay } from 'node:timers/promises';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { AppAutoscalingService } from '../../applications/services/app-autoscaling.service';
import { AppManagementService } from '../../applications/services/app-management.service';
import { poolerNames } from '../../applications/utils/db-pooler.core';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { StackInstanceState } from '../core/stack-instance-state.core';
import {
  InstanceSchedulesService,
  unlessGone,
} from '../data/instance-schedules.service';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import {
  Attempt,
  InstanceAttemptsService,
} from '../executor/instance-attempts.service';
import { OutOfDateError } from '../executor/executor-errors';
import {
  AFTER_TROUBLE_MS,
  HOLD_MS,
  NEXT_LOOK_MS,
  PassOutcome,
  gaveUp,
  inFull,
  isOver as isTooLong,
  named,
} from '../executor/pass';
import {
  HeldInstance,
  StackInstancesRepository,
} from '../repositories/stack-instances.repository';
import { StackCopyService } from '../services/stack-copy.service';
import {
  InstanceSleep,
  Link,
  chainOf,
  hasSleepWork,
  isOver,
  isUp,
  isWaking,
  podsOf,
  standingOf,
  startedAt,
} from './instance-sleep.core';
import { InstanceSleepRepository } from './instance-sleep.repository';

/** A server may have to be added and made ready first. */
const ROOM_WAIT_MS = 15 * 60_000;
/** One that has not come up by then may never have run: the others are not kept waiting for it. */
const START_WAIT_MS = 5 * 60_000;
/** Somebody is looking at a page that waits for it. */
const WAKE_LOOK_MS = process.env.NODE_ENV === 'test' ? 0 : 2_000;

/**
 * Stops everything of an instance that was put to sleep, and starts it again
 * when it is woken. Like the executor, which holds the instance around it, one
 * call is one short pass over what is recorded and what runs.
 */
@Injectable()
export class InstanceSleeperService {
  private readonly logger = new Logger(InstanceSleeperService.name);

  constructor(
    private readonly instances: StackInstancesRepository,
    private readonly sleeps: InstanceSleepRepository,
    private readonly attempts: InstanceAttemptsService,
    private readonly copies: StackCopyService,
    private readonly management: AppManagementService,
    private readonly autoscaling: AppAutoscalingService,
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly schedules: InstanceSchedulesService,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
  ) {}

  async advance(held: HeldInstance): Promise<PassOutcome> {
    const instance = await this.instances.findById(held.id);
    if (
      !instance ||
      instance.generation !== held.generation ||
      !hasSleepWork(instance)
    ) {
      return again(instance?.state ?? StackInstanceState.REMOVED);
    }
    return isWaking(instance)
      ? this.wake(held, instance)
      : this.putDown(held, instance);
  }

  private async putDown(
    held: HeldInstance,
    instance: StackInstanceEntity,
  ): Promise<PassOutcome> {
    const { state, asleep } = instance;
    try {
      const space = await this.look(instance);
      await this.schedules.suspend(
        space.kubeconfig,
        space.chain.map((l) => l.app),
        true,
      );
      const running = new Set<string>();
      for (const { app } of [...space.chain].reverse()) {
        // What uses it goes first, so nothing writes to a database that is stopping.
        const used = space.chain.some(
          (link) => link.needs.includes(app.id) && running.has(link.app.id),
        );
        // A copy of its volume that ends gives it back the copies it had.
        const runs = app.replicas !== 0 || isUp(space.pods, app.id);
        if (!used && runs) await this.stop(held, space, app);
        if (used || podsOf(space.pods, app.id).length) running.add(app.id);
      }
      if (space.pods.some((pod) => !isOver(pod))) {
        await this.assertCurrent(held);
        return { state, againInMs: NEXT_LOOK_MS };
      }
      await this.sleeps.write(held, { ...asleep, down: true });
      return { state, againInMs: null };
    } catch (error) {
      if (error instanceof OutOfDateError) return again(state);
      this.logger.warn(
        `Instance ${held.id} is not all stopped yet: ${inFull(error)}`,
      );
      return { state, againInMs: AFTER_TROUBLE_MS };
    }
  }

  private async wake(
    held: HeldInstance,
    instance: StackInstanceEntity,
  ): Promise<PassOutcome> {
    const { state, asleep } = instance;
    let attempt: Attempt | null = null;
    try {
      attempt = await this.attempts.open(instance, held.generation);
      if (asleep.down) {
        const { down: _, ...rest } = asleep;
        if (!(await this.sleeps.write(held, rest))) throw outOfDate();
      }
      return await this.start(held, instance, attempt);
    } catch (error) {
      if (error instanceof OutOfDateError) return again(state);
      this.logger.warn(
        `Instance ${held.id} is not awake yet: ${inFull(error)}`,
      );
      const since =
        attempt && (await this.attempts.trouble(attempt, error.message));
      return isTooLong(since)
        ? this.backToSleep(held, instance, attempt, gaveUp(error))
        : { state, againInMs: AFTER_TROUBLE_MS };
    }
  }

  private async start(
    held: HeldInstance,
    instance: StackInstanceEntity,
    attempt: Attempt,
  ): Promise<PassOutcome> {
    const space = await this.look(instance);
    const since = attempt.createdAt.getTime();
    const passed = (from: number, ms: number) => Date.now() - from > ms;
    const wanted = instance.asleep.copies;
    const up = new Set<string>();
    const waitingFor: string[] = [];
    const late: ApplicationEntity[] = [];
    let noRoom = false;
    for (const { app, needs } of space.chain) {
      if (!wanted[app.id]) {
        up.add(app.id);
        continue;
      }
      // One that needs it and comes later has not been looked at: two may name each other.
      const waits = needs.some(
        (id) =>
          !up.has(id) &&
          space.chain.findIndex((l) => l.app.id === id) <
            space.chain.findIndex((l) => l.app.id === app.id),
      );
      const standing = standingOf(space.pods, app.id);
      const asked = app.replicas > 0;
      if (!waits) await this.startOne(held, space, app, wanted[app.id]);
      if (standing === 'ready') {
        up.add(app.id);
        continue;
      }
      noRoom ||= standing === 'no_room';
      const at = startedAt(space.pods, app.id) ?? since;
      if (asked && standing === 'starting' && passed(at, START_WAIT_MS)) {
        up.add(app.id);
        late.push(app);
        continue;
      }
      waitingFor.push(app.componentName ?? app.name);
    }
    if (noRoom && passed(since, ROOM_WAIT_MS)) {
      return this.backToSleep(
        held,
        instance,
        attempt,
        'There was no room on the cluster to start it again, so it went back to sleep. Its data is as it was. Wake it again once there is room.',
      );
    }
    if (waitingFor.length) {
      return this.goOn(held, attempt, {
        waitingFor,
        progress: Math.floor((up.size / space.chain.length) * 90),
      });
    }
    await this.schedules.suspend(
      space.kubeconfig,
      space.chain.map((l) => l.app),
      false,
    );
    await this.settleStatuses(space, wanted, late);
    const lastError = late.length
      ? `${named(late.map((a) => a.componentName ?? a.name))} started again and did not come up. Look at its logs.`
      : null;
    if (
      !(await this.instances.move(held, StackInstanceState.READY, {
        lastError,
      }))
    ) {
      return this.goOn(held, attempt, { waitingFor: [], progress: 90 });
    }
    await this.attempts.close(attempt);
    return { state: StackInstanceState.READY, againInMs: null };
  }

  private async goOn(
    held: HeldInstance,
    attempt: Attempt,
    { waitingFor, progress }: { waitingFor: string[]; progress: number },
  ): Promise<PassOutcome> {
    await this.assertCurrent(held);
    await this.attempts.say(attempt, progress, {
      waitingFor,
      trouble: null,
      troubleSince: null,
    });
    await delay(WAKE_LOOK_MS);
    return again(StackInstanceState.PREPARING);
  }

  /** What had started is stopped again by the next pass. */
  private async backToSleep(
    held: HeldInstance,
    { asleep, dataWanted }: StackInstanceEntity,
    attempt: Attempt,
    why: string,
  ): Promise<PassOutcome> {
    const { ASLEEP } = StackInstanceState;
    const { down: _, ...rest } = asleep;
    const gaveUpAt = new Date().toISOString();
    if (!(await this.sleeps.write(held, { ...rest, gaveUpAt }))) {
      return again(StackInstanceState.PREPARING);
    }
    const { leaves } = dataWanted ?? {};
    // Whoever was told that it goes once awake reads now that it stays: nothing removes it later in their name alone.
    const stays = leaves && {
      dataWanted: { ...dataWanted, leaves: { ...leaves, auto: true as const } },
    };
    if (await this.instances.move(held, ASLEEP, { lastError: why, ...stays })) {
      await this.attempts.close(attempt, why);
    }
    return again(ASLEEP);
  }

  private async stop(
    held: HeldInstance,
    space: Space,
    app: ApplicationEntity,
  ): Promise<void> {
    await this.assertCurrent(held);
    await this.scalePooler(space, app, 0);
    await unlessGone(this.management.stop(app.id));
  }

  private async startOne(
    held: HeldInstance,
    space: Space,
    app: ApplicationEntity,
    copies: number,
  ): Promise<void> {
    if (app.replicas >= copies) return;
    await this.assertCurrent(held);
    // Its copies last: they are what says that this was done.
    await this.scalePooler(space, app, 1);
    if (app.scaling?.enabled) await this.autoscaling.reconcile(app);
    if (!app.replicas) await unlessGone(this.management.start(app.id, true));
    if (copies > 1) {
      await unlessGone(this.management.applyReplicas(app.id, copies, true));
    }
  }

  private async scalePooler(
    { kubeconfig }: Space,
    { pooler, slug, k8sNamespace }: ApplicationEntity,
    copies: number,
  ): Promise<void> {
    if (!pooler?.enabled) return;
    await unlessGone(
      this.k8s.scaleWorkload(
        kubeconfig,
        'Deployment',
        k8sNamespace,
        poolerNames(slug).deployment,
        copies,
      ),
    );
  }

  /** A look at them while they were starting may have said something else. */
  private async settleStatuses(
    { chain }: Space,
    copies: InstanceSleep['copies'],
    late: ApplicationEntity[],
  ): Promise<void> {
    const woken = chain.map((l) => l.app).filter((app) => copies[app.id]);
    for (const [status, apps] of [
      [ApplicationStatus.RUNNING, woken.filter((app) => !late.includes(app))],
      [ApplicationStatus.DEGRADED, late],
    ] as const) {
      if (!apps.length) continue;
      await this.applications.update(
        { id: In(apps.map((app) => app.id)) },
        { status },
      );
    }
  }

  private async look(instance: StackInstanceEntity): Promise<Space> {
    const { id, clusterId, namespace } = instance;
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (!cluster?.kubeconfigEncrypted) {
      throw new Error('The cluster cannot be reached.');
    }
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    const { snapshotSealed } = await this.instances.sealedOf(id);
    const applications = await this.applications.find({
      where: { stackInstanceId: id, deletedAt: IsNull() },
    });
    return {
      instance,
      kubeconfig,
      chain: chainOf(
        snapshotSealed
          ? this.copies.unseal(snapshotSealed)
          : ({ components: [] } as never),
        applications,
      ),
      pods: await this.k8s.listPodsByLabel(kubeconfig, namespace, ''),
    };
  }

  private async assertCurrent(held: HeldInstance): Promise<void> {
    if (!(await this.instances.keep(held, HOLD_MS))) throw outOfDate();
  }
}

interface Space {
  instance: StackInstanceEntity;
  kubeconfig: string;
  chain: Link[];
  pods: V1Pod[];
}

const outOfDate = () =>
  new OutOfDateError('Something else is wanted of it now.');

const again = (state: StackInstanceState): PassOutcome => ({
  state,
  againInMs: 0,
});
