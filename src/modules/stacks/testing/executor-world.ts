import { ApplicationEntity } from '../../applications/entities/application.entity';
import { CatalogAppDefinitionEntity } from '../../catalog/entities/catalog-app-definition.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import {
  InfrastructureOperationEntity,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import type { CopyAnswers } from '../core/copy-remap.core';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import {
  StackInstanceEntity,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import { CopyComponentsService } from '../executor/copy-components.service';
import { CopyRowsService } from '../executor/copy-rows.service';
import { InstanceAttemptsService } from '../executor/instance-attempts.service';
import {
  InstanceAddressesPort,
  InstanceRemovalPort,
} from '../executor/instance-ports';
import { InstanceQueue } from '../executor/instance-queue.service';
import { InstanceRoundsService } from '../executor/instance-rounds.service';
import { LastBackupRequestsService } from '../last-backup/last-backup-requests.service';
import { PreviewLeavingService } from '../last-backup/preview-leaving.service';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import { InstanceSleepService } from '../sleep/instance-sleep.service';
import { InstanceSleeperService } from '../sleep/instance-sleeper.service';
import { InstanceVisitsService } from '../sleep/instance-visits.service';
import { instanceLeaving } from '../stack-errors';
import { ANSWERS, INSTANCE, instanceRow } from './executor-instance';
import {
  InstanceRows,
  MemoryInstances,
  MemorySleeps,
} from './memory-instances';
import { mortalWorld } from './mortal-world';
import { memoryDatabase } from './memory-database';
import { releasesWorld, type Op } from './executor-releases';
import { workloadsWorld } from './executor-workloads';
import { wireInstanceExecutor, wireStackInstances } from './wire-instances';
import { dataServices } from './data-services';
import { dataWorld } from './data-world';
import { settingsWorld } from './settings-world';
import { copyWorld, id, seal, unseal } from './stack-copy-world';

export { ANSWERS, INSTANCE, REQUESTER } from './executor-instance';

/** The executor over the stack of `copyWorld`, with releases that end when told to. */
export async function executorWorld(
  given: {
    versions?: StackInstanceVersion[];
    answers?: CopyAnswers;
    /** Changes the original before anything is made of it. */
    original?: (world: ReturnType<typeof copyWorld>) => void;
  } = {},
) {
  const w = copyWorld();
  given.original?.(w);
  const { tables, repositories } = w;
  tables.instances.push(await instanceRow(w, given));
  const [instance] = tables.instances;
  const instanceRows = new InstanceRows(tables.instances);
  repositories.set(StackInstanceEntity, instanceRows);
  repositories.set(
    CatalogAppDefinitionEntity,
    new MemoryRepository([{ id: id(31) }, { id: id(32) }]),
  );
  (tables.clusters[0] as ClusterEntity).kubeconfigEncrypted = seal('kc');

  const { life, calls, mortal } = mortalWorld();
  const { repository, db } = memoryDatabase(repositories);

  let clock = Date.now();
  const ops = new MemoryRepository<Op>([], () => new Date(++clock));
  repositories.set(InfrastructureOperationEntity, ops as never);
  const instances = new MemoryInstances(instanceRows, tables.apps);
  const own = () => tables.apps.filter((a) => a.stackInstanceId === INSTANCE);
  const appOf = (name: string) => own().find((a) => a.componentName === name);

  const removals: string[] = [];
  const removal: InstanceRemovalPort = {
    advance: async (instanceId) => {
      removals.push(instanceId);
      if (instance.lockExpiresAt > new Date()) {
        return { state: S.REMOVING, again: true };
      }
      tables.apps.splice(
        0,
        tables.apps.length,
        ...tables.apps.filter((a) => a.stackInstanceId !== instanceId),
      );
      instance.state = S.REMOVED;
      return { state: S.REMOVED, again: false };
    },
    due: async () => (instance.state === S.REMOVING ? [INSTANCE] : []),
  };
  const spaces: object[] = [];
  const space = {
    untrusted: false,
    prepare: async (_id: string, request: { untrusted?: boolean }) => {
      if (life.silent) throw new Error('connect ETIMEDOUT');
      spaces.push(request);
      space.untrusted ||= !!request.untrusted;
      return { warnings: [], untrusted: space.untrusted };
    },
    confirm: async () => ({ runtime: { untrusted: false } }),
    isolated: true,
    isIsolated: async () => space.isolated,
  };
  const cluster = dataWorld(life);
  const { released, deploys, settleReleases, failRelease } = releasesWorld(
    ops,
    own,
    cluster,
  );
  const {
    pods,
    changed,
    management,
    standing,
    standingSince,
    strangers,
    scaled,
    k8s,
  } = workloadsWorld(life, own, cluster);
  const disk = {
    hold: async (): Promise<string | null> => null,
    check: async () => new Map<string, string | null>(),
  };
  const copied: object[] = [];
  const finished: string[] = [];
  /** Where each finished install was told its parts answer. */
  const finishedAt: Array<Record<string, string>> = [];
  const addresses = {
    reserve: async () => ({
      'shop.example.com': 'shop-c0d3x1.preview.example.org',
      'stats.example.com': 'stats-c0d3x1.preview.example.org',
    }),
    publish: async (): Promise<string | null> => {
      if (instance.realData) cluster.happened.push('publish');
      return null;
    },
    close: async () => {
      cluster.happened.push('close addresses');
    },
  } as InstanceAddressesPort;
  const access = {
    refuses: new Set<string>(),
    copied: [] as string[][],
  };
  const encryption = { encrypt: seal, decrypt: unseal };
  const attempts = new InstanceAttemptsService(
    mortal('operations', ops) as never,
  );
  const autoscaled: string[] = [];
  const images = mortal('images', {
    copy: async (copy: object) => {
      copied.push(copy);
    },
  });
  const components = new CopyComponentsService(
    mortal('applications', repository(ApplicationEntity)) as never,
    mortal('installs', repository(CatalogInstallEntity)) as never,
    mortal('operations', ops) as never,
    repository(ClusterEntity) as never,
    mortal('deploys', deploys) as never,
    mortal('management', management) as never,
    images as never,
    mortal('catalog', {
      finishCopy: async (installId: string, hosts: Record<string, string>) => {
        finished.push(installId);
        finishedAt.push(hosts);
      },
    }) as never,
    k8s as never,
    encryption as never,
  );
  const {
    data,
    realData,
    copier,
    plans,
    busy,
    asking,
    brokers,
    definitions,
    schedules,
    backups,
    through,
    protection,
    lease,
    stops,
    history,
    lookedAt,
  } = dataServices({
    mortal,
    repository,
    encryption,
    k8s,
    reader: w.reader,
    octokit: cluster.octokit,
    components,
    management,
    images,
    space,
    autoscaled,
    access,
  });
  const sleeps = new MemorySleeps(instanceRows);
  const sleeper = new InstanceSleeperService(
    mortal('instances', instances),
    mortal('sleeps', sleeps),
    attempts,
    w.service,
    mortal('management', management) as never,
    {
      reconcile: async (app: ApplicationEntity) => {
        autoscaled.push(app.componentName);
      },
    } as never,
    mortal('k8s', k8s) as never,
    encryption as never,
    mortal('applications', repository(ApplicationEntity)) as never,
    schedules,
    repository(ClusterEntity) as never,
  );
  /** What a last backup would hold, and what it would be told of it. */
  const lastBackups = {
    plan: {
      of: [] as object[],
      stack: 'Shop' as string | null,
      whyNot: null as { kind: string; reason: string } | null,
      notKept: [] as string[],
      keptUntil: new Date(),
    },
    whose: [] as object[],
  };
  const planned = {
    plan: async (_: unknown, whose: object) => {
      lastBackups.whose.push(whose);
      return structuredClone(lastBackups.plan);
    },
  };
  const stackRow = { id: instance.stackId, previews: null as object | null };
  const leaving = new PreviewLeavingService(
    new MemoryRepository([stackRow]) as never,
    mortal('instances', instances),
    planned as never,
    {
      wakeUp: (...asked: Parameters<InstanceSleepService['wakeUp']>) =>
        sleep.wakeUp(...asked),
    } as never,
    mortal('sleeps', sleeps),
  );
  const executor = wireInstanceExecutor(
    mortal('instances', instances),
    attempts,
    w.service,
    new CopyRowsService(mortal('db', db) as never, {} as never),
    components,
    data,
    mortal('space', space) as never,
    mortal('disk', disk) as never,
    encryption as never,
    sleeper,
    leaving,
    removal,
    addresses,
  );
  const jobs: Array<{ instanceId: string; jobId?: string; delay?: number }> =
    [];
  const queue = new InstanceQueue({
    add: async (
      _name: string,
      data: { instanceId: string },
      opts: { jobId?: string; delay?: number },
    ) => {
      if (opts.jobId && jobs.some((j) => j.jobId === opts.jobId)) return;
      jobs.push({ ...data, jobId: opts.jobId, delay: opts.delay });
    },
  } as never);
  const work = new InstanceWorkRepository(instanceRows as never);
  const admission = {
    asked: [] as Record<string, any>[],
    room: true,
    request: async (input: Record<string, any>) => {
      admission.asked.push(input);
      const { realData = null, settings = null } = input;
      return { instance: { ...instance, realData, settings }, created: true };
    },
    assertRoomAgain: async () => {
      if (!admission.room) throw new Error('There is no room');
    },
    extend: async (instanceId: string, at: Date) => {
      if (!(await instances.extend(instanceId, at))) throw instanceLeaving();
    },
  };
  const chosen = settingsWorld();
  const service = wireStackInstances(
    instances,
    work,
    admission as never,
    w.service,
    w.reader,
    {
      canOnInstance: async () => !access.refuses.has('read'),
      can: async (_u: unknown, action: string) => !access.refuses.has(action),
      assertCanOnInstance: async (_u: unknown, act: string) => {
        if (access.refuses.has(act)) throw new Error(`Not allowed to ${act}`);
      },
      assertCanCreate: async () => undefined,
      assertCanCopyData: async (_u: unknown, from: ApplicationEntity[]) => {
        access.copied.push(from.map((a) => a.id));
      },
      filterReadable: async (_u: unknown, apps: ApplicationEntity[]) =>
        apps.filter((a) => w.readable.has(a.id)),
    } as never,
    attempts,
    encryption as never,
    queue,
    realData,
    repository(ApplicationEntity) as never,
    definitions,
    chosen.settings,
    new LastBackupRequestsService(instances, planned as never),
    plans,
  );
  const sleep = new InstanceSleepService(
    service,
    instances,
    sleeps,
    work,
    admission as never,
    queue,
    repository(ApplicationEntity) as never,
    ops as never,
  );
  const visits = new InstanceVisitsService(instances, sleeps, sleep);
  const told: number[] = [];
  const rounds = new InstanceRoundsService(
    work,
    leaving,
    queue,
    disk as never,
    {
      tell: async (all: object[]) => {
        told.push(all.length);
      },
    } as never,
    attempts,
    removal,
  );

  return {
    ...w,
    copies: w.service,
    instance,
    executor,
    service,
    lastBackups,
    planned,
    leaving,
    stackRow,
    sleep,
    sleeps,
    visits,
    standing,
    standingSince,
    strangers,
    suspended: cluster.suspended,
    scaled,
    rounds,
    instances,
    ops,
    life,
    calls,
    released,
    settleReleases,
    failRelease,
    removals,
    spaces,
    copied,
    finished,
    addresses,
    finishedAt,
    access,
    work,
    admission,
    disk,
    jobs,
    pods,
    k8s,
    lease,
    stops,
    history,
    lookedAt,
    told,
    management,
    cluster,
    asking,
    busy,
    /** What it is made with, as somebody answered it. */
    sealAnswers: (answers: object) => {
      instance.answersSealed = seal(
        JSON.stringify({ ...(given.answers ?? ANSWERS), ...answers }),
      );
    },
    plans,
    copier,
    realData,
    backups,
    through,
    protection,
    brokers,
    definitions,
    chosen,
    space,
    autoscaled,
    own,
    appOf,
    attemptsOf: () =>
      ops.rows.filter(
        (o) => o.operationType !== OperationType.DEPLOY_APPLICATION,
      ),
    /** The same stack, with its components recorded the other way round. */
    reverseSnapshot: () => {
      const snapshot = w.service.unseal(instance.snapshotSealed);
      snapshot.components.reverse();
      instance.snapshotSealed = w.service.seal(snapshot);
    },
    /** The stack was made of something else when it was recorded. */
    recordOtherwise: (
      change: (recorded: ReturnType<typeof w.service.unseal>) => void,
    ) => {
      const snapshot = w.service.unseal(instance.snapshotSealed);
      change(snapshot);
      instance.snapshotSealed = w.service.seal(snapshot);
    },
    /** Something other than Flui starts it, and it may be gone again before anybody looks. */
    startBehind: (name: string, { isGone = false } = {}) => {
      const { id: appId } = appOf(name);
      changed(appId);
      if (isGone) return;
      pods.set(appId, [
        { metadata: { name: `${name}-late` }, status: { phase: 'Running' } },
      ]);
    },
    /** The process comes back, and the lock of the dead worker has run out. */
    revive: () => {
      Object.assign(life, { dead: false, dieAt: 0 });
      if (instance.lockExpiresAt) instance.lockExpiresAt = new Date(0);
      // A real one is not that long ago; this only says nobody has it.
      if (instance.lockToken) instance.lockExpiresAt = new Date(Date.now() - 1);
    },
    /** Passes, with releases that end well in between, until it stops asking. */
    async drive(times = 40): Promise<S> {
      for (let i = 0; i < times; i++) {
        const { state, againInMs } = await executor.advance(INSTANCE);
        if (againInMs === null) return state;
        this.settleReleases();
      }
      throw new Error(
        `Still going after ${times} passes: ${cluster.happened.join(', ')}`,
      );
    },
  };
}

export type ExecutorWorld = Awaited<ReturnType<typeof executorWorld>>;
