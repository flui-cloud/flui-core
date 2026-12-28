/* eslint-disable sonarjs/function-return-type --
   What they return is one union, told apart by whoever reads it. */
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ReleaseOvertakenError } from '../../applications/services/application-deploy.service';
import { CatalogAppDefinitionEntity } from '../../catalog/entities/catalog-app-definition.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import {
  MemoryRepository,
  matches,
} from '../../sandbox/testing/memory-repository';
import type { CopyAnswers } from '../core/copy-remap.core';
import {
  StackInstanceState as S,
  canMove,
} from '../core/stack-instance-state.core';
import type { InstanceData } from '../data/instance-data.core';
import {
  StackInstanceEntity,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import { CopyComponentsService } from '../executor/copy-components.service';
import { CopyRowsService } from '../executor/copy-rows.service';
import { InstanceAttemptsService } from '../executor/instance-attempts.service';
import { InstanceExecutorService } from '../executor/instance-executor.service';
import {
  InstanceAddressesPort,
  InstanceRemovalPort,
} from '../executor/instance-ports';
import { InstanceQueue } from '../executor/instance-queue.service';
import { InstanceRoundsService } from '../executor/instance-rounds.service';
import { StackInstancesService } from '../executor/stack-instances.service';
import { LastBackupRequestsService } from '../last-backup/last-backup-requests.service';
import { PreviewLeavingService } from '../last-backup/preview-leaving.service';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import {
  HeldInstance,
  StackInstancesRepository,
} from '../repositories/stack-instances.repository';
import { InstanceSleepRepository } from '../sleep/instance-sleep.repository';
import { InstanceSleepService } from '../sleep/instance-sleep.service';
import { InstanceSleeperService } from '../sleep/instance-sleeper.service';
import { InstanceVisitsService } from '../sleep/instance-visits.service';
import { instanceLeaving } from '../stack-errors';
import { dataServices } from './data-services';
import { dataWorld } from './data-world';
import { settingsWorld } from './settings-world';
import { STACK_ID, copyWorld, id, seal, unseal } from './stack-copy-world';

export const INSTANCE = id(900);
export const REQUESTER = id(901);
export const ANSWERS: CopyAnswers = {
  'umami-umami': { UMAMI_ADMIN_PASSWORD: { use: 'value', value: 'a new one' } },
  api: {
    STRIPE_KEY: { use: 'value', value: 'sk_test_of_the_copy' },
    PARTNER_URL: { use: 'source' },
    GATEWAY_KEY: { use: 'nothing' },
  },
};
const HOUR = 3_600_000;

type Op = InfrastructureOperationEntity & { metadata: Record<string, any> };

class Died extends Error {}

/** Written with the expressions the repositories use in place of values. */
class InstanceRows extends MemoryRepository<StackInstanceEntity> {
  update = async (where: never, set: object) => {
    const found = this.rows.filter((row) => matches(row as never, where));
    for (const row of found) {
      for (const [key, value] of Object.entries(set)) {
        if (key === 'asleep' && typeof value === 'function') {
          const { forLastBackup: _, ...rest } = row.asleep ?? ({} as never);
          row.asleep &&= rest as never;
          continue;
        }
        const written =
          typeof value !== 'function'
            ? value
            : value() === 'now()'
              ? new Date()
              : key === 'updatedAt'
                ? row.updatedAt
                : key === 'lockExpiresAt'
                  ? row.lockExpiresAt > new Date()
                    ? row.lockExpiresAt
                    : null
                  : row.generation + 1;
        Object.assign(row, { [key]: written });
      }
    }
    return { affected: found.length };
  };
  find = async (query: never) =>
    (await super.find(query)) as StackInstanceEntity[];
}

/** The same conditions as the database's, over an array; the others are read from the real one. */
class MemoryInstances extends StackInstancesRepository {
  private tokens = 0;
  constructor(
    private readonly memory: InstanceRows,
    private readonly apps: ApplicationEntity[],
  ) {
    super(memory as never);
  }
  async findById(instanceId: string) {
    const row = await this.memory.findOne({ where: { id: instanceId } });
    return row && { ...row };
  }
  // As from a database: what a worker changes and does not write is lost with it.
  async dataOf(instanceId: string) {
    return structuredClone(await super.dataOf(instanceId));
  }
  writeData(
    held: HeldInstance,
    data: InstanceData,
    versions?: StackInstanceVersion[],
  ) {
    return super.writeData(held, structuredClone(data), versions);
  }
  async hold(instanceId: string, ttl: number) {
    const [row] = this.memory.rows.filter((r) => r.id === instanceId);
    if (!row || row.state === S.REMOVED) return null;
    if (row.lockExpiresAt && row.lockExpiresAt > new Date()) return null;
    row.lockToken = `token-${++this.tokens}`;
    row.lockExpiresAt = new Date(Date.now() + ttl);
    return { id: row.id, token: row.lockToken, generation: row.generation };
  }
  async release({ id: instanceId, token }: HeldInstance) {
    await this.memory.update({ id: instanceId, lockToken: token } as never, {
      lockToken: null,
      lockExpiresAt: null,
    });
  }
  async move(
    held: HeldInstance,
    to: S,
    facts: { lastError?: string; dataWanted?: object } = {},
  ) {
    const [row] = this.memory.rows.filter(
      (r) =>
        r.id === held.id &&
        r.lockToken === held.token &&
        r.generation === held.generation &&
        canMove(r.state, to),
    );
    const waits = this.apps.some(
      (a) => a.stackInstanceId === held.id && a.status === 'waiting_for_room',
    );
    if (!row || (to === S.READY && waits)) return false;
    Object.assign(row, {
      state: to,
      lastError: facts.lastError ?? null,
      ...(facts.dataWanted ? { dataWanted: facts.dataWanted } : {}),
      ...(to === S.READY ? { asleep: null } : {}),
    });
    return true;
  }
}

class MemorySleeps extends InstanceSleepRepository {
  constructor(private readonly memory: InstanceRows) {
    super(memory as never);
  }
  async notDown() {
    return this.memory.rows.filter(
      (r) => r.state === S.ASLEEP && !r.asleep?.down,
    );
  }
}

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
  tables.instances.push({
    id: INSTANCE,
    code: 'c0d3x1',
    stackId: STACK_ID,
    projectId: w.instance().projectId,
    clusterId: 'c1',
    namespace: 'i-shop-c0d3x1',
    state: S.REQUESTED,
    generation: 1,
    originKey: 'c0d3x1',
    origin: { via: 'dashboard' },
    requestedBy: REQUESTER,
    versions: given.versions ?? [],
    dependencyChoices: [],
    reserved: { cpuMillicores: 100, memoryMi: 128 },
    ceiling: { cpuMillicores: 4000, memoryMi: 4096, storageMi: 20480 },
    snapshotSealed: w.service.seal(await w.service.photograph(STACK_ID)),
    answersSealed: seal(JSON.stringify(given.answers ?? ANSWERS)),
    dataCheckedAt: null,
    expiresAt: new Date(Date.now() + 72 * HOUR),
    lockToken: null,
    lockExpiresAt: null,
    cleaningSince: null,
    remains: [],
    removedAt: null,
    lastError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as StackInstanceEntity);
  const [instance] = tables.instances;
  const instanceRows = new InstanceRows(tables.instances);
  repositories.set(StackInstanceEntity, instanceRows);
  repositories.set(
    CatalogAppDefinitionEntity,
    new MemoryRepository([{ id: id(31) }, { id: id(32) }]),
  );
  (tables.clusters[0] as ClusterEntity).kubeconfigEncrypted = seal('kc');

  const life = { dead: false, calls: 0, dieAt: 0, silent: false };
  const calls: string[] = [];
  /** Every call to something that keeps or does anything: where a worker can die. */
  const mortal = <T extends object>(name: string, target: T): T =>
    new Proxy(target, {
      get(on, key) {
        const value = Reflect.get(on, key, on);
        if (typeof value !== 'function' || key === 'create') return value;
        return async (...args: unknown[]) => {
          const die = (when: string) => {
            if (life.dead) throw new Died(`${name}.${String(key)}`);
            if (++life.calls !== life.dieAt) return;
            life.dead = true;
            throw new Died(`${when} ${name}.${String(key)}`);
          };
          die('before');
          calls.push(`${name}.${String(key)}`);
          const answer = await value.apply(on, args);
          die('after');
          return answer;
        };
      },
    });

  const repository = <T extends object>(entity: unknown) =>
    repositories.get(entity) as unknown as MemoryRepository<T>;
  const manager = {
    find: (e: unknown, q: never) => repository(e).find(q),
    findOne: (e: unknown, q: never) => repository(e).findOne(q),
    save: async (e: unknown, rows: object[]) => {
      for (const row of rows) {
        const table = repository<object>(e);
        await table.save({ status: undefined, ...table.create(row) });
      }
    },
  };
  const db = {
    manager,
    transaction: async (work: (m: unknown) => Promise<void>) => {
      const before = [...repositories.values()].map(
        (r) => [r.rows, [...r.rows]] as const,
      );
      try {
        await work(manager);
      } catch (error) {
        for (const [rows, were] of before) {
          rows.splice(0, rows.length, ...were);
        }
        throw error;
      }
    },
  };

  let clock = Date.now();
  const ops = new MemoryRepository<Op>([], () => new Date(++clock));
  repositories.set(InfrastructureOperationEntity, ops as never);
  const instances = new MemoryInstances(instanceRows, tables.apps);
  const own = () => tables.apps.filter((a) => a.stackInstanceId === INSTANCE);
  const appOf = (name: string) => own().find((a) => a.componentName === name);
  const released: string[] = [];
  const pods = new Map<string, object[]>();

  const deploys = {
    setDesiredImage: async (
      appId: string,
      image: string,
      by: { expectedGeneration: number },
    ) => {
      const app = own().find((a) => a.id === appId);
      if (by.expectedGeneration !== (app.desiredImageGeneration ?? 0)) {
        throw new ReleaseOvertakenError();
      }
      app.desiredImageGeneration = by.expectedGeneration + 1;
      Object.assign(app, { imageRef: image, status: 'updating' });
      released.push(app.componentName);
      cluster.happened.push(
        `release ${app.componentName}${app.replicas > 1 ? ` x${app.replicas}` : ''}`,
      );
      const op = ops.create({
        operationType: OperationType.DEPLOY_APPLICATION,
        status: OperationStatus.PENDING,
        resourceId: appId,
        metadata: { imageRef: image, generation: app.desiredImageGeneration },
      });
      return ops.save(op);
    },
  };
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
  /** What was changed of each workload, as the cluster counts it. */
  const changes = new Map<string, number>();
  const changed = (appId: string) =>
    void changes.set(appId, (changes.get(appId) ?? 1) + 1);
  const management = {
    stop: async (appId: string) => {
      const app = own().find((a) => a.id === appId);
      changed(appId);
      Object.assign(app, { replicas: 0, status: 'stopped' });
      if (cluster.staying.has(appId))
        pods.set(appId, cluster.staying.get(appId));
      else pods.delete(appId);
      cluster.happened.push(`stop ${app.componentName}`);
    },
    start: async (appId: string) => {
      const app = own().find((a) => a.id === appId);
      changed(appId);
      Object.assign(app, { replicas: app.replicas || 1, status: 'running' });
      cluster.happened.push(`start ${app.componentName}`);
    },
    applyReplicas: async (appId: string, replicas: number) => {
      changed(appId);
      Object.assign(
        own().find((a) => a.id === appId),
        { replicas },
      );
    },
  };
  const autoscaled: string[] = [];
  /** What a look at the whole space finds: a copy of what runs, ready unless said otherwise. */
  const standing = new Map<
    string,
    'starting' | 'no_room' | 'stopping' | 'given_back'
  >();
  const standingSince = new Map<string, Date>();
  /** In its space, and of nothing Flui knows. */
  const strangers: object[] = [];
  const podsNow = () =>
    own()
      .filter(
        (a) =>
          a.replicas > 0 ||
          ['stopping', 'given_back'].includes(standing.get(a.id)),
      )
      .map(({ id: appId }) => ({
        metadata: {
          labels: { 'flui-app-id': appId },
          creationTimestamp: standingSince.get(appId) ?? new Date(),
          ...(standing.get(appId) === 'stopping'
            ? { deletionTimestamp: new Date() }
            : {}),
        },
        status: {
          phase: 'Running',
          conditions: [
            {
              type: 'PodScheduled',
              status: standing.get(appId) === 'no_room' ? 'False' : 'True',
            },
            { type: 'Ready', status: standing.has(appId) ? 'False' : 'True' },
          ],
        },
      }));
  const { suspended } = cluster;
  const scaled: string[] = [];
  const k8s = {
    ...cluster.k8s,
    getResource: async (k: string, kind: string, name: string) => {
      const of = ['Deployment', 'StatefulSet'].includes(kind)
        ? own().find((a) => a.slug === name)
        : undefined;
      if (!of || life.silent) return cluster.k8s.getResource(k, kind, name);
      return {
        metadata: { uid: `uid-${of.id}`, generation: changes.get(of.id) ?? 1 },
      };
    },
    deletePodAsSeen: async (
      _k: string,
      _n: string,
      { name }: { name: string },
    ) => {
      if (cluster.stuck.has(name)) return false;
      for (const of of [pods, cluster.staying]) {
        for (const [appId, there] of of) {
          of.set(
            appId,
            there.filter(
              (p) =>
                (p as { metadata: { name: string } }).metadata.name !== name,
            ),
          );
        }
      }
      return cluster.k8s.deletePodAsSeen();
    },
    scaleWorkload: async (
      _k: string,
      _kind: string,
      _n: string,
      name: string,
      copies: number,
    ) => void scaled.push(`${name} ${copies}`),
    listPodsByLabel: async (_k: string, space: string, label: string) => {
      if (life.silent) throw new Error('connect ETIMEDOUT');
      if (!label) return [...podsNow(), ...strangers];
      const [key, value] = label.split('=');
      return key === 'flui-app-id'
        ? (pods.get(value) ?? [])
        : cluster.podsOf(label, space);
    },
  };
  const images = mortal('images', {
    copy: async (copy: object) => void copied.push(copy),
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
      reconcile: async (app: ApplicationEntity) =>
        void autoscaled.push(app.componentName),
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
  const executor = new InstanceExecutorService(
    mortal('instances', instances),
    attempts,
    w.service,
    new CopyRowsService(mortal('db', db) as never),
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
  const service = new StackInstancesService(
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
    { tell: async (all: object[]) => void told.push(all.length) } as never,
    attempts,
    removal,
  );

  const open = () =>
    ops.rows.filter(
      (o) =>
        o.operationType === OperationType.DEPLOY_APPLICATION && !o.completedAt,
    );
  const end = (op: Op, status: OperationStatus, more: Partial<Op> = {}) => {
    const app = own().find((a) => a.id === op.resourceId);
    Object.assign(op, { status, completedAt: new Date(), ...more });
    const newest = op.metadata.generation === app?.desiredImageGeneration;
    if (app && newest) {
      app.status = (
        status === OperationStatus.COMPLETED ? 'running' : 'failed'
      ) as never;
    }
  };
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
    suspended,
    scaled,
    rounds,
    instances,
    ops,
    life,
    calls,
    released,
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
    /** Every release that is going ends well. */
    settleReleases: () => {
      for (const op of open()) {
        end(op, OperationStatus.COMPLETED);
        cluster.volumeOf(own().find((a) => a.id === op.resourceId));
      }
      cluster.endJobs();
    },
    failRelease: (
      name: string,
      errorMessage = 'exit code 1',
      currentStep: OperationStep | null = OperationStep.APP_DEPLOY_WAIT_READY,
    ) => {
      const op = open().find((o) => o.resourceId === appOf(name).id);
      end(op, OperationStatus.FAILED, { errorMessage, currentStep } as never);
      return op;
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
