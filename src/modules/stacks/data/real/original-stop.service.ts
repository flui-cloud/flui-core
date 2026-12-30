import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import {
  AppEventActorType,
  AppEventType,
} from '../../../applications/enums/app-event-type.enum';
import { installIdOf } from '../../../applications/services/application-grouping.core';
import { AppRevisionsRepository } from '../../../applications/repositories/app-revisions.repository';
import {
  PAUSABLE,
  VolumePauseLeaseService,
  isPausedByAnother,
  onceStopped,
  runningOf,
} from '../../../applications/services/volume-pause-lease.service';
import { DATA_JOB_LABEL } from '../../../infrastructure/egress/egress-policy.core';
import {
  InfrastructureOperationEntity,
  OperationStatus,
} from '../../../infrastructure/servers/entities/infrastructure-operations.entity';
import { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import type { DescribedApp } from '../../../data-capabilities/data-capabilities.core';
import { CannotGoOnError } from '../../executor/executor-errors';
import { DataWork, named } from '../data-work';
import { InstanceData, isGoing, lastOf } from '../instance-data.core';
import { isStore } from '../step-scripts.core';
import { copiesVolumes } from './engines/engines.core';
import { READ_AGAIN } from './engines/volume-jobs.core';
import { OpenStopsService } from './open-stops.service';
import {
  OriginalStopCheckService,
  bySpace,
  nameOf,
  ofApps,
} from './original-stop-check.service';
import {
  ASKED_FOR_MS,
  MOST_STOPPED_MINUTES,
  NOT_KEPT,
  TOO_LONG,
  OriginalStop,
  StoppedWorkload,
  holdsOriginal,
  isStopOpen,
  stoppingMs,
  USUAL_CLOSING_SECONDS,
} from './original-stop.core';

const SCHEDULED = 'flui.cloud/resource=scheduled-job';
const STARTED = `The original did not stay stopped until the copy was over: something of it was started, or Flui itself was. Its files and databases are not of one moment. ${NOT_KEPT}`;
const didNotStop = (stop: OriginalStop) =>
  `The original did not stop within ${Math.round(stoppingMs(stop) / 60_000)} minutes. ${NOT_KEPT}`;
const COULD_NOT_STOP = `The original could not be stopped: the cluster did not answer, or did not allow it. ${NOT_KEPT}`;
const ANOTHER_COPY = 'another copy of the original to be over';
const NOT_STOPPED = 'The original was not stopped for this copy.';
const ASKED_LONG_AGO = `It was asked to stop the original more than ${ASKED_FOR_MS / 3_600_000} hours ago, so it was not stopped. Ask again.`;

/** What writes: every program of the original but its databases, which are read while they run. */
export const isStoppedForIt = (
  app: DescribedApp &
    Pick<ApplicationEntity, 'labels' | 'imageRef' | 'sourceType'>,
): boolean => !isStore(app) || copiesVolumes(app);

/**
 * Stops the original while the last of its files and all of its databases are
 * copied, so that they are of one moment, and gives it back as it was. What is
 * stopped carries the mark of it on the cluster, so whoever finds it there
 * knows what to give back, also when nothing of this is left to do it.
 */
@Injectable()
export class OriginalStopService {
  private readonly logger = new Logger(OriginalStopService.name);

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    private readonly lease: VolumePauseLeaseService,
    private readonly revisions: AppRevisionsRepository,
    private readonly k8s: KubernetesService,
    private readonly check: OriginalStopCheckService,
    private readonly openStops: OpenStopsService,
  ) {}

  /**
   * First of all in every pass: whether what is stopped may stay so. What is
   * still awaited, or null; throws when the copy is lost because of it.
   */
  async watch(w: DataWork): Promise<string | null> {
    const { real, renewed = 0 } = w.data;
    const { again } = w.wanted;
    // Asked for again meanwhile: whatever this was for is thrown away.
    const isWanted = !again || again.generation <= renewed;
    if (real?.state === 'copying' && real.stop?.lost && isWanted) {
      await this.fail(w, real.stop.lost);
    }
    if (!holdsOriginal(real?.stop)) return null;
    if (real.stop.state === 'over' || !isWanted) return this.end(w);
    if (Date.now() >= Date.parse(real.stop.until)) await this.fail(w, TOO_LONG);
    if (!(await this.isStill(w))) await this.fail(w, STARTED);
    return null;
  }

  /**
   * Once only the last of it is left to copy. What is awaited; null when the
   * databases may be filled, or there is nothing to stop.
   */
  async advance(
    w: DataWork,
    assertMayStop: (apps: ApplicationEntity[]) => Promise<void>,
  ): Promise<string | null> {
    const { real } = w.data;
    if (!w.instance.realData.stopOriginal || real?.state !== 'copying') {
      return null;
    }
    if (real.stop && !isStopOpen(real.stop)) return null;
    if (!holdsOriginal(real.stop)) {
      const before = await this.othersFirst(w);
      if (!this.isReady(w)) return null;
      if (Date.now() - Date.parse(w.instance.realData.at) > ASKED_FOR_MS) {
        throw new CannotGoOnError(ASKED_LONG_AGO);
      }
      if (before) return before;
      const awaited = await this.begin(w, assertMayStop);
      if (awaited) return awaited;
    }
    if (real.stop.state === 'stopping') {
      const awaited = await this.settle(w);
      if (awaited) return awaited;
    }
    const isCopied = real.databases.every(
      (id) => lastOf(w.data, { kind: 'copy', component: id })?.state === 'done',
    );
    if (!isCopied) return null;
    if (!(await this.isStill(w))) await this.fail(w, STARTED);
    return this.end(w);
  }

  /** Whether a run may go on while the rest is seen to. */
  letsGoOn(
    { real }: InstanceData,
    run: { waits?: true; receives?: true },
  ): boolean {
    return !!run.waits || (!!run.receives && holdsOriginal(real?.stop));
  }

  /** Starts again whatever is stopped for this copy. False while not all of it could be. */
  async giveBack(
    kubeconfig: string,
    { real }: Pick<InstanceData, 'real'>,
  ): Promise<boolean> {
    const { stop } = real ?? {};
    if (!isStopOpen(stop)) return true;
    const was = await this.lease
      .arePaused(
        kubeconfig,
        stop.workloads.map((w) => ({ ...w, generation: undefined })),
      )
      .catch(() => false);
    if (!(await this.lease.letGo(kubeconfig, stop.workloads))) return false;
    stop.endedAt = new Date().toISOString();
    this.openStops.lookAgain(kubeconfig, stop.workloads);
    if (was) await this.note(stop, AppEventType.START);
    return true;
  }

  private async end(w: DataWork): Promise<string | null> {
    const { stop } = w.data.real;
    if (stop.state !== 'over') {
      stop.state = 'over';
      await w.save();
    }
    if (!(await this.giveBack(w.kubeconfig, w.data))) {
      return 'the original to start again';
    }
    await w.save();
    return null;
  }

  /** Whoever goes on from here has to find it lost as well, though the original is back. */
  private async fail(w: DataWork, why: string): Promise<never> {
    w.data.real.stop.lost = why;
    await this.giveBack(w.kubeconfig, w.data);
    await w.save();
    throw new CannotGoOnError(why);
  }

  /** All that can be done while it runs is done: its files read once, and its databases have where to go. */
  private isReady({ data }: DataWork): boolean {
    const { databases, awaiting = [] } = data.real;
    return databases.every(
      (id) =>
        awaiting.includes(id) ||
        lastOf(data, { kind: 'copy', component: id })?.waits,
    );
  }

  /** Two copies that both want it stopped would each wait for the other to be over. */
  private async othersFirst({
    held,
    instance,
    kubeconfig,
    work,
  }: DataWork): Promise<string | null> {
    const { stackId } = work.snapshot.source;
    const { at } = instance.realData;
    const other = await this.check.otherOf(kubeconfig, stackId, held.id, at);
    if (!other || other.awaited) return other?.awaited ?? null;
    throw new CannotGoOnError(`${NOT_STOPPED} ${other.why}`);
  }

  /** Written down before it is looked at, as an operation on the original is: one of the two sees the other. */
  private async begin(
    w: DataWork,
    assertMayStop: (apps: ApplicationEntity[]) => Promise<void>,
  ): Promise<string | null> {
    const { data, kubeconfig } = w;
    const parts = await this.partsOf(w);
    const goesOn = await this.whatGoesOn(w, parts);
    if (goesOn) return goesOn;
    const stopped = parts.filter(isStoppedForIt);
    const { inTheWay, closingSeconds } = await this.check.look(
      kubeconfig,
      w.work.snapshot.source.stackId,
      stopped,
    );
    if (inTheWay?.awaited) return inTheWay.awaited;
    if (inTheWay) {
      throw new CannotGoOnError(`${NOT_STOPPED} ${inTheWay.why}`);
    }
    const stop: OriginalStop = {
      state: 'asked',
      ...fromNow(),
      apps: parts.map((a) => a.id),
      ...(closingSeconds > USUAL_CLOSING_SECONDS ? { closingSeconds } : {}),
      workloads: [],
    };
    data.real.stop = stop;
    await w.save();
    const busy = await this.whatGoesOn(w, parts);
    if (busy) {
      delete data.real.stop;
      await w.save();
      return busy;
    }
    await assertMayStop(stopped);
    const { at, until } = fromNow();
    const workloads = await this.runningNow(kubeconfig, stopped, at);
    Object.assign(stop, { state: 'stopping', at, until, workloads });
    await w.save();
    await w.work.assertCurrent();
    try {
      await this.lease.hold(kubeconfig, workloads, { at, until });
    } catch (error) {
      if (!(error instanceof ConflictException)) {
        // Not tried again: each time, the original would stop and start.
        await this.fail(w, COULD_NOT_STOP);
      }
      delete data.real.stop;
      await w.save();
      return ANOTHER_COPY;
    }
    try {
      await w.work.assertCurrent();
    } catch (error) {
      // Whoever goes on with it now may have looked before it was stopped.
      await this.lease.letGo(kubeconfig, workloads);
      throw error;
    }
    await this.note(stop, AppEventType.STOP);
    return null;
  }

  /** Nothing of it is left running, and then the rest is copied. */
  private async settle(w: DataWork): Promise<string | null> {
    const { data, kubeconfig } = w;
    const { stop } = data.real;
    const parts = (await this.partsOf(w)).filter(isStoppedForIt);
    for (const [space, ids] of bySpace(parts)) {
      const pods = await this.k8s.listPodsByLabel(
        kubeconfig,
        space,
        ofApps(ids),
      );
      if (pods.every(isOver)) continue;
      if (Date.now() - Date.parse(stop.at) > stoppingMs(stop)) {
        await this.fail(w, didNotStop(stop));
      }
      return 'the original to stop';
    }
    for (const run of data.runs) {
      if (!run.waits || !isGoing(run)) continue;
      await this.k8s.execInPod(
        kubeconfig,
        run.place,
        `${DATA_JOB_LABEL}=${run.id}`,
        'step',
        READ_AGAIN,
      );
    }
    stop.state = 'stopped';
    await w.save();
    return null;
  }

  /** What would be cut short, or would write while it is copied. */
  private async whatGoesOn(
    { kubeconfig, data }: DataWork,
    parts: ApplicationEntity[],
  ): Promise<string | null> {
    // What is done to an application of the catalog is written down under its install.
    const idsOf = (a: ApplicationEntity) =>
      [a.id, installIdOf(a)].filter(Boolean);
    const operation = await this.operations.findOne({
      where: {
        resourceId: In(parts.flatMap(idsOf)),
        status: In([OperationStatus.PENDING, OperationStatus.IN_PROGRESS]),
      },
    });
    const at =
      operation && parts.find((a) => idsOf(a).includes(operation.resourceId));
    if (at) {
      return `what is going on in ${named([nameOf(at)])} of the original to be over`;
    }
    const own = new Set(data.runs.map((r) => r.id));
    for (const [space, ids] of bySpace(parts)) {
      for (const kind of PAUSABLE) {
        const all = await this.list(kubeconfig, kind, space, ids);
        if (all.some(isPausedByAnother)) {
          return ANOTHER_COPY;
        }
      }
      const scheduled = await this.k8s.listResourcesOrThrow(
        kubeconfig,
        'Job',
        `${ofApps(ids)},${SCHEDULED}`,
        space,
      );
      if (!scheduled.every(isOver)) {
        return 'a scheduled job of the original to be over';
      }
      const copies = await this.k8s.listResourcesOrThrow(
        kubeconfig,
        'Job',
        DATA_JOB_LABEL,
        space,
      );
      const isOwn = ({ metadata }: Read) =>
        own.has(metadata.labels[DATA_JOB_LABEL].replace(/-to$/, ''));
      if (!copies.every((job) => isOver(job) || isOwn(job))) {
        return ANOTHER_COPY;
      }
    }
    return null;
  }

  /** Nothing of it was started again, nor began since, by anybody. */
  private async isStill(w: DataWork): Promise<boolean> {
    const { stop } = w.data.real;
    if (!(await this.lease.arePaused(w.kubeconfig, stop.workloads))) {
      return false;
    }
    const parts = (await this.partsOf(w)).filter(isStoppedForIt);
    if ((await this.runningNow(w.kubeconfig, parts, stop.at)).length) {
      return false;
    }
    for (const [space, ids] of bySpace(parts)) {
      const scheduled = await this.k8s.listResourcesOrThrow(
        w.kubeconfig,
        'Job',
        `${ofApps(ids)},${SCHEDULED}`,
        space,
      );
      const since = Date.parse(stop.at);
      if (scheduled.some((job) => createdAt(job) > since)) return false;
    }
    return true;
  }

  private async runningNow(
    kubeconfig: string,
    apps: ApplicationEntity[],
    pausedAt: string,
  ): Promise<StoppedWorkload[]> {
    const found: StoppedWorkload[] = [];
    for (const [namespace, ids] of bySpace(apps)) {
      for (const kind of PAUSABLE) {
        for (const live of await this.list(kubeconfig, kind, namespace, ids)) {
          const replicas = runningOf({ ...live, kind });
          const { name, labels } = live.metadata;
          const app = labels['flui-app-id'];
          if (!replicas) continue;
          const of = { app, kind, name, namespace, replicas, pausedAt };
          found.push({ ...of, ...onceStopped({ ...live, kind }) });
        }
      }
    }
    return found;
  }

  private list(
    kubeconfig: string,
    kind: string,
    space: string,
    ids: string[],
  ): Promise<Read[]> {
    return this.k8s.listResourcesOrThrow(kubeconfig, kind, ofApps(ids), space);
  }

  private partsOf({ work }: DataWork): Promise<ApplicationEntity[]> {
    return this.applications.find({
      where: {
        id: In(work.snapshot.components.map((c) => c.applicationId)),
        deletedAt: IsNull(),
      },
    });
  }

  /** In the history of each, for whoever wonders why it did not answer. */
  private async note(
    { workloads, until }: OriginalStop,
    eventType: AppEventType,
  ): Promise<void> {
    try {
      for (const applicationId of new Set(workloads.map((w) => w.app))) {
        await this.revisions.createAuditEvent({
          applicationId,
          eventType,
          actor: { type: AppEventActorType.SYSTEM },
          changeMetadata: { reason: 'copy_of_its_data', until },
        });
      }
    } catch (error) {
      this.logger.warn(`Not noted in its history: ${error.message}`);
    }
  }
}

interface Read {
  kind?: string;
  metadata: {
    name: string;
    labels?: Record<string, string>;
    creationTimestamp?: string | Date;
  };
  status?: {
    phase?: string;
    conditions?: Array<{ type: string; status: string }>;
  };
}

const fromNow = () => ({
  at: new Date().toISOString(),
  until: new Date(Date.now() + MOST_STOPPED_MINUTES * 60_000).toISOString(),
});

const createdAt = ({ metadata }: Read): number =>
  new Date(metadata.creationTimestamp ?? 0).getTime();

/** A job or a pod. */
const isOver = ({ status }: Pick<Read, 'status'>): boolean =>
  ['Succeeded', 'Failed'].includes(status?.phase) ||
  !!status?.conditions?.some(
    (c) => ['Complete', 'Failed'].includes(c.type) && c.status === 'True',
  );
