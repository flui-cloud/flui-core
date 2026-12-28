/* eslint-disable sonarjs/function-return-type --
   What they return is one union, told apart by whoever reads it. */
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ReleaseOvertakenError } from '../../applications/services/application-deploy.service';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CatalogAppDefinitionEntity } from '../../catalog/entities/catalog-app-definition.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { SandboxTenantEntity } from '../../sandbox/entities/sandbox-tenant.entity';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import type { CloneStackDto } from '../dto/stack-clone.dto';
import { CloneFenceService } from '../data/clone-fence.service';
import { StackEntity } from '../entities/stack.entity';
import { CloneAttemptsService } from '../executor/clone-attempts.service';
import { CloneExecutorService } from '../executor/clone-executor.service';
import { CloneMembersRemoval } from '../executor/clone-members.removal';
import { CloneQueue } from '../executor/clone-queue.service';
import { CopyComponentsService } from '../executor/copy-components.service';
import { CopyRowsService } from '../executor/copy-rows.service';
import { InstanceAttemptsService } from '../executor/instance-attempts.service';
import { StackCloningRepository } from '../repositories/stack-cloning.repository';
import { CloneAccessService } from '../services/clone-access.service';
import { CopyImagesService } from '../services/copy-images.service';
import { StackClonesService } from '../services/stack-clones.service';
import { StackMembershipService } from '../services/stack-membership.service';
import { stackNotFound } from '../stack-errors';
import { dataServices } from './data-services';
import { dataWorld } from './data-world';
import { STACK_ID, copyWorld, id, seal, unseal } from './stack-copy-world';

type Op = InfrastructureOperationEntity & { metadata: Record<string, any> };

export const ALICE = {
  userId: id(901),
  email: 'alice@example.com',
} as AuthenticatedUser;
/** Whose the applications of the original are. */
export const BOB = id(902);
export const OTHER_PROJECT = id(3);

class Died extends Error {}

/** Permanent copies of the stack of `copyWorld`, with releases that end when told to. */
export function cloneWorld(
  original?: (world: ReturnType<typeof copyWorld>) => void,
) {
  const w = copyWorld();
  original?.(w);
  const { tables, repositories } = w;
  const { projectId } = w.instance();
  const [source] = tables.stacks;
  Object.assign(source, { cloning: null, origin: 'grouped' });
  for (const cluster of tables.clusters) {
    Object.assign(cluster, {
      name: cluster.id,
      status: 'ready',
      kubeconfigEncrypted: seal('kc'),
    });
  }
  for (const row of [...tables.apps, ...tables.installs]) {
    Object.assign(row, { userId: BOB, userEmail: 'bob@example.com' });
  }
  const connections = [
    { id: id(90), userId: BOB, repositoryFullName: 'acme/shop' },
    { id: id(91), userId: ALICE.userId, repositoryFullName: 'Acme/Shop' },
  ];
  /** Who can neither read the repository nor download a private image today. */
  const shutOut = new Set<string>();
  const registry = { asked: [] as Array<string | null>, isPrivate: false };
  const signIn = {
    address: 'https://flui.example/authz' as string | undefined,
  };
  let clock = Date.now();
  const tick = () => new Date(++clock);
  const ops = new MemoryRepository<Op>([], tick);
  const projects = [
    { id: projectId, slug: 'shop' },
    { id: OTHER_PROJECT, slug: 'staging' },
  ];
  const guests: object[] = [];
  repositories.set(InfrastructureOperationEntity, ops as never);
  repositories.set(ProjectEntity, new MemoryRepository(projects));
  repositories.set(SandboxTenantEntity, new MemoryRepository(guests));
  repositories.set(
    CatalogAppDefinitionEntity,
    new MemoryRepository([{ id: id(31) }, { id: id(32) }]),
  );
  const repository = <T extends object>(entity: unknown) =>
    repositories.get(entity) as unknown as MemoryRepository<T>;

  const life = { dead: false, calls: 0, dieAt: 0, silent: false };
  const cluster = dataWorld(life);
  const mortal = <T extends object>(name: string, target: T): T =>
    new Proxy(target, {
      get(on, key) {
        const value = Reflect.get(on, key, on);
        if (typeof value !== 'function' || key === 'create') return value;
        return async (...args: unknown[]) => {
          const die = () => {
            if (life.dead) throw new Died(`${name}.${String(key)}`);
            if (++life.calls !== life.dieAt) return;
            life.dead = true;
            throw new Died(`${name}.${String(key)}`);
          };
          die();
          const answer = await value.apply(on, args);
          die();
          return answer;
        };
      },
    });

  const manager = {
    create: (_e: unknown, row: object) => ({ deletedAt: null, ...row }),
    find: (e: unknown, q: never) => repository(e).find(q),
    findOne: async (e: unknown, q: never) => repository(e).findOne(q),
    query: async () => [{ now: tick() }],
    update: (e: unknown, where: never, set: object) =>
      repository(e).update(
        where,
        Object.fromEntries(
          Object.entries(set).filter(([, v]) => typeof v !== 'function'),
        ),
      ),
    save: async (e: unknown, given?: object | object[]): Promise<unknown> => {
      // Called with an entity alone, as only stacks are.
      if (!given) return manager.save(StackEntity, e as object);
      for (const row of [given].flat()) {
        const table = repository<object>(e);
        await table.save(
          table.rows.includes(row)
            ? row
            : { status: undefined, ...table.create(row) },
        );
      }
      return given;
    },
  };
  const db = {
    manager,
    transaction: async <T>(work: (m: unknown) => Promise<T>): Promise<T> => {
      const before = [...repositories.values()].map(
        (r) => [r.rows, [...r.rows]] as const,
      );
      try {
        return await work(manager);
      } catch (error) {
        for (const [rows, were] of before) {
          rows.splice(0, rows.length, ...were);
        }
        throw error;
      }
    },
  };

  const cloneRow = () => tables.stacks.find((s) => s.id !== STACK_ID);
  const own = () =>
    tables.apps.filter((a) => a.stackId === cloneRow()?.id && !a.deletedAt);
  const appOf = (name: string) => own().find((a) => a.componentName === name);
  const released: string[] = [];
  const deploys = {
    fails: null as string | null,
    setDesiredImage: async (
      appId: string,
      image: string,
      by: { expectedGeneration: number },
    ) => {
      const app = tables.apps.find((a) => a.id === appId);
      if (by.expectedGeneration !== (app.desiredImageGeneration ?? 0)) {
        throw new ReleaseOvertakenError();
      }
      app.desiredImageGeneration = by.expectedGeneration + 1;
      Object.assign(app, { imageRef: image, status: 'updating' });
      released.push(app.componentName);
      cluster.happened.push(`release ${app.componentName}`);
      return ops.save(
        ops.create({
          operationType: OperationType.DEPLOY_APPLICATION,
          status: OperationStatus.PENDING,
          resourceId: appId,
          metadata: { imageRef: image, generation: app.desiredImageGeneration },
        }),
      );
    },
    deleteApplication: async (appId: string) => {
      removed.push(appId);
      if (deploys.fails) return { errorMessage: deploys.fails };
      tables.apps.find((a) => a.id === appId).deletedAt = new Date();
      return {};
    },
  };
  /** Whatever a removal was asked for, applications and installs. */
  const removed: string[] = [];
  const installer = {
    uninstall: async (installId: string) => {
      removed.push(installId);
      const row = tables.installs.find((i) => i.id === installId);
      Object.assign(row, { deletedAt: new Date() });
      for (const app of tables.apps) {
        if (installIdOf(app) === installId) app.deletedAt = new Date();
      }
      return { operation: {} };
    },
  };
  const images: Array<{ from: string; to: string }> = [];
  const pods = new Map<string, object[]>();
  const encryption = { encrypt: seal, decrypt: unseal };

  const clones = new StackCloningRepository(mortal('db', db) as never);
  const found = clones.find.bind(clones) as typeof clones.find;
  const write = clones.writeData.bind(clones) as typeof clones.writeData;
  // As from a database: what a worker changes and does not write is lost with it.
  clones.find = async (stackId) => structuredClone(await found(stackId));
  clones.writeData = (held, data) => write(held, structuredClone(data));
  const membership = new StackMembershipService(db as never);
  const rows = new CopyRowsService(db as never);
  const copier = {
    copy: async (copy: { from: string; to: string }) => void images.push(copy),
  };
  const operations = mortal('operations', ops) as never;
  const management = {
    stop: async (appId: string) => {
      const app = tables.apps.find((a) => a.id === appId);
      Object.assign(app, { replicas: 0, status: 'stopped' });
      pods.set(appId, cluster.staying.get(appId) ?? []);
      cluster.happened.push(`stop ${app.componentName}`);
    },
    start: async () => undefined,
    applyReplicas: async () => undefined,
  };
  const k8s = {
    ...cluster.k8s,
    listPodsByLabel: async (_k: string, space: string, label: string) =>
      label.startsWith('flui-app-id=')
        ? (pods.get(label.split('=')[1]) ?? [])
        : cluster.podsOf(label, space),
  };
  /** What a person may do with the data of the original, and what was asked about it. */
  const dataAccess = {
    refuses: new Set<string>(),
    copied: [] as string[][],
    into: {},
  };
  const servers = { apart: true };
  const imagesMortal = mortal('images', copier);
  const components = new CopyComponentsService(
    mortal('applications', repository(ApplicationEntity)) as never,
    mortal('installs', repository(CatalogInstallEntity)) as never,
    operations,
    repository(ClusterEntity) as never,
    mortal('deploys', deploys) as never,
    mortal('management', management) as never,
    imagesMortal as never,
    mortal('catalog', { finishCopy: async () => undefined }) as never,
    k8s as never,
    encryption as never,
  );
  const {
    data,
    realData,
    asking,
    busy,
    brokers,
    definitions,
    backups,
    through,
    protection,
  } = dataServices({
    mortal,
    repository,
    encryption,
    k8s,
    reader: w.reader,
    octokit: cluster.octokit,
    components,
    management,
    images: imagesMortal,
    space: { isIsolated: async () => servers.apart },
    autoscaled: [],
    access: dataAccess,
  });
  const spaces: Array<[string, Record<string, string>]> = [];
  cluster.notMade.add('p-staging');
  const executor = new CloneExecutorService(
    clones,
    new InstanceAttemptsService(operations),
    w.service,
    rows,
    components,
    new CloneMembersRemoval(
      repository(ApplicationEntity) as never,
      repository(CatalogInstallEntity) as never,
      mortal('deploys', deploys) as never,
      mortal('installer', installer) as never,
    ),
    imagesMortal as never,
    data,
    new CloneFenceService(
      repository(ClusterEntity) as never,
      mortal('k8s', k8s) as never,
      {
        ensure: async (
          _k: string,
          space: string,
          labels: Record<string, string>,
        ) => {
          spaces.push([space, labels]);
          cluster.notMade.delete(space);
          return null;
        },
      } as never,
      encryption as never,
    ),
    operations,
  );
  const jobs: string[] = [];
  const queue = new CloneQueue(
    {
      add: async (_n: string, data: { stackId: string }) =>
        void jobs.push(data.stackId),
    } as never,
    clones,
    new CloneAttemptsService(ops as never, repository(StackEntity) as never),
  );

  /** What the caller may not do: a permission, or one and where. */
  const refuses = new Set<string>();
  const forbid = (what: string) => {
    if (refuses.has(what)) throw new Error(`Not allowed to ${what}`);
  };
  const access = {
    assertCanInProject: async (
      _u: unknown,
      permission: string,
      target: { projectId: string },
    ) => forbid(`${permission} in ${target.projectId}`),
    assertCanCreate: async () => forbid('create'),
    assertCan: async (_u: unknown, permission: string) => forbid(permission),
    can: async (_u: unknown, permission: string) => !refuses.has(permission),
  };
  const stacks = {
    get: async (_u: unknown, inProject: string, stackId: string) => {
      const row = tables.stacks.find(
        (s) => s.id === stackId && !s.deletedAt && s.projectId === inProject,
      );
      if (!row) throw stackNotFound();
      return {
        id: row.id,
        name: row.name,
        clusterId: row.clusterId,
        projectId: row.projectId,
        saved: true,
        partial: false,
        components: tables.apps
          .filter((a) => a.stackId === row.id && !a.deletedAt)
          .map((a) => ({ name: a.componentName, applications: [a] })),
      };
    },
  };
  const elsewhere = { refused: [] as object[], notes: [] as string[] };
  const imagesThere = new CopyImagesService(
    {
      asPulledBy: async ({ userId }: ApplicationEntity) => {
        registry.asked.push(userId ?? null);
        return registry.isPrivate && (!userId || shutOut.has(userId))
          ? { state: 'denied' }
          : { state: 'found', architectures: [] };
      },
      onFluiRegistry: async () => ({ state: 'found', architectures: [] }),
    } as never,
    {
      liveNodeFacts: async () =>
        new Map([['server-1', { takesNewApps: true, architecture: 'x86' }]]),
    } as never,
    w.reader,
  );
  const room: Record<string, any> = {
    canDeploy: true,
    reason: 'available',
    available: { cpu: '1', memory: '1Gi' },
  };
  const service = new StackClonesService(
    db as never,
    stacks as never,
    w.service,
    {
      check: async (...asked: Parameters<CopyImagesService['check']>) => {
        const { refused, notes } = await imagesThere.check(...asked);
        return {
          refused: [...elsewhere.refused, ...refused],
          notes: [...elsewhere.notes, ...notes],
        };
      },
    } as never,
    access as never,
    membership,
    rows,
    clones,
    {
      checkResourceAvailability: async () => {
        if (room.silent) throw new Error('ETIMEDOUT');
        return room;
      },
    } as never,
    queue,
    new CloneAccessService(
      w.reader,
      {
        findById: async (key: string) => connections.find((c) => c.id === key),
        findByUserId: async (userId: string) =>
          connections.filter((c) => c.userId === userId),
      } as never,
      {
        getOctokit: async (userId: string) => ({
          repos: {
            get: async () => {
              if (shutOut.has(userId)) {
                throw Object.assign(new Error('Not Found'), { status: 404 });
              }
            },
          },
        }),
      } as never,
    ),
    { resolveGatewayForwardAuthAddress: async () => signIn.address } as never,
    realData,
    definitions,
  );

  const open = () =>
    ops.rows.filter(
      (o) =>
        o.operationType === OperationType.DEPLOY_APPLICATION && !o.completedAt,
    );
  const end = (op: Op, status: OperationStatus, more: object = {}) => {
    Object.assign(op, { status, completedAt: new Date(), ...more });
    const app = tables.apps.find((a) => a.id === op.resourceId);
    app.status = (
      status === OperationStatus.COMPLETED ? 'running' : 'failed'
    ) as never;
  };
  /** What the cluster shows of an application, with one container as given. */
  const podOf = ({ slug, imageRef }: ApplicationEntity, seen: object) => [
    {
      status: { containerStatuses: [{ name: slug, image: imageRef, ...seen }] },
      spec: { containers: [{ name: slug, image: imageRef }] },
    },
  ];
  const world = {
    ...w,
    copier,
    cluster,
    data,
    asking,
    busy,
    backups,
    through,
    protection,
    brokers,
    spaces,
    dataAccess,
    servers,
    podOf,
    connections,
    shutOut,
    registry,
    signIn,
    copies: w.service,
    projectId,
    source,
    service,
    executor,
    clones,
    membership,
    queue,
    ops,
    life,
    released,
    removed,
    images,
    pods,
    jobs,
    refuses,
    elsewhere,
    room,
    deploys,
    guests,
    cloneRow: cloneRow as () => StackEntity,
    own,
    appOf,
    cloneOps: () =>
      ops.rows.filter((o) => o.operationType === OperationType.CLONE_STACK),
    clone: (dto: Partial<CloneStackDto> = {}) =>
      service.create(ALICE, projectId, STACK_ID, {
        name: 'Shop two',
        ...ANSWERED,
        ...dto,
      }),
    settleReleases: () => {
      for (const op of open()) {
        end(op, OperationStatus.COMPLETED);
        cluster.volumeOf(tables.apps.find((a) => a.id === op.resourceId));
      }
      cluster.endJobs();
    },
    failRelease: (name: string, errorMessage = 'exit code 1') =>
      end(
        open().find((o) => o.resourceId === appOf(name).id),
        OperationStatus.FAILED,
        { errorMessage, currentStep: OperationStep.APP_DEPLOY_WAIT_READY },
      ),
    /** The process comes back, and the lock of the dead worker has run out. */
    revive: () => {
      Object.assign(life, { dead: false, dieAt: 0 });
      const { cloning } = cloneRow();
      if (cloning?.lock) cloning.lock.until = new Date(0).toISOString();
    },
    async drive(times = 40): Promise<void> {
      for (let i = 0; i < times; i++) {
        if ((await executor.advance(cloneRow().id)) === null) return;
        world.settleReleases();
      }
      throw new Error(`Still going after ${times} passes`);
    },
  };
  return world;
}

export const ANSWERED = {
  answers: [
    {
      component: 'umami-umami',
      name: 'UMAMI_ADMIN_PASSWORD',
      use: 'value',
      value: 'a new one',
    },
    { component: 'api', name: 'STRIPE_KEY', use: 'value', value: 'sk_test' },
    { component: 'api', name: 'PARTNER_URL', use: 'source' },
    { component: 'api', name: 'GATEWAY_KEY', use: 'nothing' },
  ],
} as Pick<CloneStackDto, 'answers'>;

export type CloneWorld = ReturnType<typeof cloneWorld>;
