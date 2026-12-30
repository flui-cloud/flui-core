jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { ApplicationEntity } from '../../applications/entities/application.entity';
import { NodeQuotaResult } from '../../infrastructure/clusters/services/node-storage-quota.service';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { InstanceReservationsService } from '../../infrastructure/clusters/services/instance-reservations.service';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { SandboxTenantEntity } from '../../sandbox/entities/sandbox-tenant.entity';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { InstanceLimits } from '../core/instance-limits.core';
import { StackInstanceSettingsEntity } from '../entities/stack-instance-settings.entity';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackEntity } from '../entities/stack.entity';
import { NewStackInstance } from '../repositories/stack-instances.repository';
import { InstanceDiskService } from './instance-disk.service';
import {
  InstanceRequest,
  StackInstanceAdmissionService,
} from './stack-instance-admission.service';
import { StackInstanceSettingsService } from './stack-instance-settings.service';

const HOUR = 3_600_000;
const app = (more: object = {}) => ({
  id: 'api',
  stackId: 's1',
  stackInstanceId: null as string | null,
  deletedAt: null as Date | null,
  resources: {
    cpu: { request: '500m', limit: '1' },
    memory: { request: '512Mi', limit: '1Gi' },
  },
  ...more,
});
const node = (name: string, more: Partial<NodeQuotaResult> = {}) => ({
  node: name,
  supported: true,
  tenancies: [],
  ...more,
});

interface World {
  limits?: Partial<InstanceLimits>;
  projectLimits?: Partial<InstanceLimits>;
  defaults?: object;
  instances?: object[];
  applications?: object[];
  areas?: object[];
  clusterStatus?: string;
  used?: number;
  readRoom?: () => Promise<never>;
  scaling?: object;
  nodes?: NodeQuotaResult[];
}

function build(world: World = {}) {
  const instances = new MemoryRepository<object>(world.instances ?? []);
  const tables = new Map<unknown, MemoryRepository<object>>([
    [
      ApplicationEntity,
      new MemoryRepository<object>([app(), ...(world.applications ?? [])]),
    ],
    [
      ClusterEntity,
      new MemoryRepository([
        { id: 'c1', name: 'prod', status: world.clusterStatus ?? 'ready' },
      ]),
    ],
    [
      ProjectEntity,
      new MemoryRepository([
        { id: 'p1', instanceLimits: world.projectLimits ?? null },
      ]),
    ],
    [SandboxTenantEntity, new MemoryRepository(world.areas ?? [])],
    [StackInstanceEntity, instances],
    [
      StackInstanceSettingsEntity,
      new MemoryRepository(
        world.limits ? [{ id: 1, limits: world.limits }] : [],
      ),
    ],
    [
      StackEntity,
      new MemoryRepository([
        {
          id: 's1',
          projectId: 'p1',
          deletedAt: null,
          instanceDefaults: world.defaults ?? null,
        },
      ]),
    ],
  ]);
  const manager = {
    query: async () => [{ now: new Date() }],
    getRepository: (entity: unknown) => tables.get(entity),
    find: (entity: unknown, query: never) => tables.get(entity)!.find(query),
    findOne: (entity: unknown, query: never) =>
      tables.get(entity)!.findOne(query),
    count: (entity: unknown, query: never) => tables.get(entity)!.count(query),
  };
  const db = {
    manager,
    transaction: (work: (m: unknown) => unknown) => work(manager),
  };
  const open = async (input: NewStackInstance) => {
    const instance = {
      id: `new-${instances.rows.length}`,
      ...input,
      projectId: 'p1',
      namespace: 'i-shop-1',
      state: 'requested',
      createdAt: new Date(),
      lockExpiresAt: null as Date | null,
      cleaningSince: null as Date | null,
    };
    instances.rows.push(instance);
    return { instance, created: true };
  };
  const reservations = new InstanceReservationsService(instances as never);
  const reconcile = jest.fn(async () => ({
    nodes: world.nodes ?? [node('server-1')],
  }));
  const service = new StackInstanceAdmissionService(
    db as never,
    {
      open,
      findById: (id: string) => instances.findOne({ where: { id } }),
      extend: async (id: string, expiresAt: Date) =>
        (await instances.update({ id }, { expiresAt })).affected === 1,
    } as never,
    new StackInstanceSettingsService(
      tables.get(StackInstanceSettingsEntity) as never,
    ),
    {
      readRoom:
        world.readRoom ??
        (async () => ({
          room: {
            total: { cpu: 10_000, memory: 10_000 },
            used: { cpu: 0, memory: world.used ?? 0 },
          },
          held: await reservations.on('c1'),
        })),
      checkResourceAvailability: async () => ({
        canDeploy: false,
        reason: 'insufficient_resources',
        reasonMessage: 'Add a server.',
        available: { cpu: '0m', memory: '0Mi' },
        ...world.scaling,
      }),
    } as never,
    reservations,
    new InstanceDiskService(db as never, { reconcile } as never),
  );
  const ask = (more: Partial<InstanceRequest> = {}) =>
    service.request({
      stackId: 's1',
      clusterId: 'c1',
      origin: { via: 'api' },
      requestedBy: null,
      ...more,
    });
  const refusal = (more: Partial<InstanceRequest> = {}) => refused(ask(more));
  return { service, ask, refusal, instances, reconcile };
}

const refused = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: { getResponse(): { code: string; message: string } }) =>
      error.getResponse(),
  );
const open = (id: string, more: object = {}) => ({
  id,
  stackId: 's1',
  projectId: 'p1',
  clusterId: 'c1',
  namespace: `i-${id}`,
  state: 'ready',
  cleaningSince: null as Date | null,
  lockExpiresAt: null as Date | null,
  expiresAt: new Date(Date.now() + 48 * HOUR),
  ...more,
});

describe('asking for a temporary instance', () => {
  it('records what it reserves, its ceiling and an end', async () => {
    const { ask } = build();
    const { instance, created } = await ask();
    expect(created).toBe(true);
    expect(instance.reserved).toEqual({ cpuMillicores: 500, memoryMi: 512 });
    expect(instance.ceiling).toEqual({
      cpuMillicores: 4000,
      memoryMi: 8192,
      storageMi: 20480,
      diskMustHold: false,
    });
    const hours = (instance.expiresAt.getTime() - Date.now()) / HOUR;
    expect(Math.round(hours)).toBe(72);
  });

  it('gives back the one already asked for with the same key, whatever the limits', async () => {
    const mine = open('mine', { originKey: 'pr-1' });
    const { ask } = build({ limits: { perStack: 0 }, instances: [mine] });
    expect(await ask({ originKey: 'pr-1' })).toMatchObject({
      instance: { id: 'mine' },
      created: false,
    });
  });

  it.each([
    ['this stack', { perStack: 1 }, open('a')],
    ['this project', { perProject: 1 }, open('a', { stackId: 's2' })],
    [
      'this installation',
      { perInstallation: 1 },
      open('a', { stackId: 's2', projectId: 'p2' }),
    ],
  ])('stops at the limit of %s and names it', async (of, limits, there) => {
    const { refusal } = build({ limits, instances: [there] });
    const { code, message } = await refusal();
    expect(code).toBe('STACK_INSTANCE_LIMIT');
    expect(message.toLowerCase()).toContain(`${of} has 1 `);
  });

  it('counts one that sleeps or is still being removed, and not one that is gone or given up on', async () => {
    const limits = { perStack: 1 };
    for (const [state, code] of [
      ['asleep', 'STACK_INSTANCE_LIMIT'],
      ['removal_blocked', 'STACK_INSTANCE_LIMIT'],
      ['removed', undefined],
      ['abandoned', undefined],
    ]) {
      const { refusal } = build({ limits, instances: [open('a', { state })] });
      expect((await refusal())?.code).toBe(code);
    }
  });

  it('follows the lower limit of the project', async () => {
    const { refusal } = build({ projectLimits: { memoryMi: 512 } });
    expect(await refusal()).toMatchObject({
      code: 'STACK_INSTANCE_TOO_LARGE',
      message: expect.stringContaining('limited to 512Mi'),
    });
  });

  it('refuses an end beyond the longest life, and one already past', async () => {
    const { refusal } = build({ limits: { maxHours: 10 } });
    const at = (hours: number) => ({
      expiresAt: new Date(Date.now() + hours * HOUR),
    });
    expect((await refusal(at(11)))?.message).toContain('at most 10 hours');
    expect((await refusal(at(-1)))?.code).toBe('STACK_INSTANCE_TOO_LONG');
    expect(await refusal(at(9))).toBeNull();
  });

  describe('for a pull request of another repository', () => {
    const origin = {
      via: 'pull_request' as const,
      pullRequest: { repository: 'acme/shop', number: 9, fork: true as const },
    };

    it('lives a day at most, extensions included, and has half the memory and storage', async () => {
      const { ask, refusal, service } = build();
      const { instance } = await ask({ origin });
      const hours = (instance.expiresAt.getTime() - Date.now()) / HOUR;
      expect(Math.round(hours)).toBe(24);
      expect(instance.ceiling).toMatchObject({
        cpuMillicores: 4000,
        memoryMi: 4096,
        storageMi: 10240,
      });
      const later = new Date(Date.now() + 25 * HOUR);
      expect((await refusal({ origin, expiresAt: later }))?.code).toBe(
        'STACK_INSTANCE_TOO_LONG',
      );
      expect((await refused(service.extend(instance.id, later)))?.code).toBe(
        'STACK_INSTANCE_TOO_LONG',
      );
    });

    it('never takes every place of the stack, nor one the stack has not', async () => {
      const { ask, refusal } = build({ limits: { perStack: 3 } });
      await ask({ origin });
      expect((await refusal({ origin }))?.message).toContain(
        'For pull requests of other repositories this stack has 1',
      );
      await ask();
      const full = build({
        limits: { perStack: 2 },
        instances: [open('a'), open('b')],
      });
      expect((await full.refusal({ origin }))?.message).toContain(
        'This stack has 2',
      );
    });
  });

  it('extends up to the longest life, counted from when it was made', async () => {
    const createdAt = new Date(Date.now() - 8 * HOUR);
    const { service } = build({
      limits: { maxHours: 10 },
      instances: [open('a', { createdAt })],
    });
    const extend = (hours: number) =>
      refused(service.extend('a', new Date(Date.now() + hours * HOUR)));
    expect(await extend(1)).toBeNull();
    expect((await extend(3))?.code).toBe('STACK_INSTANCE_TOO_LONG');
  });

  it('can be asked about first: every refusal at once, and nothing recorded', async () => {
    const mine = open('mine');
    const { service, instances } = build({ instances: [mine] });
    const ask = { stackId: 's1', clusterId: 'c1' };
    const free = await service.foresee(ask);
    expect(free).toMatchObject({
      blocked: [],
      room: 'now',
      counted: { stack: 1, project: 1, installation: 1 },
      need: { cpuMillicores: 500 },
    });
    const crowded = build({ used: 8500 });
    expect(await crowded.service.foresee(ask)).toMatchObject({
      room: 'none',
      blocked: [{ code: 'STACK_INSTANCE_NO_ROOM' }],
    });

    const full = build({
      instances: [mine],
      used: 8500,
      limits: { perStack: 1, memoryMi: 128, maxHours: 24 },
      scaling: { canDeploy: true, reason: 'autoscaling_pending' },
    });
    const soon = await full.service.foresee(ask);
    expect(soon.room).toBe('new_server');
    expect(soon.blocked.map((b) => b.code)).toEqual([
      'STACK_INSTANCE_TOO_LARGE',
      'STACK_INSTANCE_LIMIT',
    ]);
    const hours = (soon.expiresAt.getTime() - Date.now()) / HOUR;
    expect(Math.round(hours)).toBe(24);
    const late = new Date(Date.now() + 48 * HOUR);
    const long = await full.service.foresee({ ...ask, expiresAt: late });
    expect(long.blocked[0].code).toBe('STACK_INSTANCE_TOO_LONG');

    const down = build({ clusterStatus: 'error' });
    expect(await down.service.foresee(ask)).toMatchObject({
      room: null,
      blocked: [{ code: 'STACK_INSTANCE_CLUSTER' }],
    });
    expect(instances.rows).toHaveLength(1);
    expect(full.instances.rows).toHaveLength(1);
  });

  it('is not for a trial area', async () => {
    const area = { id: 't', projectId: 'p1' };
    const inUse = build({ areas: [{ ...area, state: 'claimed' }] });
    expect((await inUse.refusal())?.code).toBe('STACK_INSTANCE_GUEST_AREA');
    const gone = build({ areas: [{ ...area, state: 'expired' }] });
    expect(await gone.refusal()).toBeNull();
  });

  it('needs a cluster that is ready and answers', async () => {
    const stopped = build({ clusterStatus: 'stopped' });
    expect((await stopped.refusal())?.message).toContain('prod is not ready');
    const silent = build({
      readRoom: () => Promise.reject(new Error('timeout')),
    });
    expect((await silent.refusal())?.message).toContain('does not answer');
    expect(silent.instances.rows).toHaveLength(0);
  });

  describe('when there is little room', () => {
    // 9000 of 10000 can be given, and an instance needs 1024 to begin with.
    it('counts what others were promised', async () => {
      const promised = open('a', {
        state: 'preparing',
        reserved: { cpuMillicores: 0, memoryMi: 600 },
      });
      const used = 7500;
      expect(await build({ used }).refusal()).toBeNull();
      const { refusal } = build({ used, instances: [promised] });
      expect(await refusal()).toMatchObject({
        code: 'STACK_INSTANCE_NO_ROOM',
        message: expect.stringContaining('Add a server.'),
      });
      const freed = { ...promised, state: 'failed' };
      expect(await build({ used, instances: [freed] }).refusal()).toBeNull();
    });

    it('counts nothing for one that sleeps, and asks for its room when it wakes', async () => {
      const sleeper = open('a', {
        state: 'asleep',
        reserved: { cpuMillicores: 0, memoryMi: 600 },
        asleep: { since: '', by: 'idle', copies: { web: 2 }, down: true },
      });
      // `worker` was stopped by a person before it fell asleep: it stays stopped.
      const applications = ['web', 'worker'].map((id) =>
        app({ id, replicas: 0, status: 'stopped', stackInstanceId: 'a' }),
      );
      const world = (more: World) =>
        build({ used: 7500, instances: [sleeper], applications, ...more });
      expect(await world({}).refusal()).toBeNull();
      const wake = (scaling: object) =>
        refused(world({ scaling }).service.assertRoomAgain(sleeper as never));
      expect(await wake({ canDeploy: true, reason: null })).toBeNull();
      expect(await wake({})).toMatchObject({
        code: 'STACK_INSTANCE_NO_ROOM',
        message: expect.stringContaining('about 1000m of CPU and up to 2048Mi'),
      });
    });

    it('goes ahead when a server is on its way, and says it waits for one', async () => {
      const scaling = { canDeploy: true, reason: 'autoscaling_pending' };
      const { instance } = await build({ used: 9900, scaling }).ask();
      expect(instance.reserved).toMatchObject({ onNewServer: true });
      const roomy = await build({ scaling }).ask();
      expect(roomy.instance.reserved).not.toHaveProperty('onNewServer');
    });

    it('holds nothing for one past its end, or left by its worker long ago', async () => {
      const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
      const asked = { reserved: { cpuMillicores: 0, memoryMi: 600 } };
      const holds = async (more: object) => {
        const there = open('a', { ...asked, state: 'preparing', ...more });
        return !!(await build({ used: 7500, instances: [there] }).refusal());
      };
      expect(await holds({})).toBe(true);
      expect(await holds({ state: 'requested' })).toBe(true);
      expect(await holds({ lockExpiresAt: ago(-1) })).toBe(true);
      expect(await holds({ lockExpiresAt: ago(20) })).toBe(true);
      expect(await holds({ lockExpiresAt: ago(40) })).toBe(false);
      expect(await holds({ expiresAt: ago(1) })).toBe(false);
      const old = { state: 'requested', expiresAt: ago(1) };
      expect(await holds(old)).toBe(false);
    });

    it('takes a server that has the room only while nobody was promised it', async () => {
      const scaling: object = { canDeploy: true, reason: null };
      expect(await build({ used: 8500, scaling }).refusal()).toBeNull();
      const { refusal } = build({ used: 9500, scaling });
      expect((await refusal())?.code).toBe('STACK_INSTANCE_NO_ROOM');
    });
  });

  describe('when the disk limit has to hold', () => {
    const limits = { diskMustHold: true };

    it.each([
      [
        'a disk that cannot',
        [node('server-1', { supported: false })],
        'server-1 cannot stop',
      ],
      [
        'more than one server',
        [node('server-1'), node('server-2')],
        'it has 2 servers',
      ],
      ['no answer', [], 'no server of it answered'],
    ])('refuses a cluster with %s, and says why', async (_w, nodes, why) => {
      const { refusal, instances } = build({ limits, nodes });
      expect(await refusal()).toMatchObject({
        code: 'STACK_INSTANCE_DISK',
        message: expect.stringContaining(why),
      });
      expect(instances.rows).toHaveLength(0);
    });

    it('does not wait for a server that would end it', async () => {
      const scaling = { canDeploy: true, reason: 'autoscaling_pending' };
      const world = build({ limits, used: 9900, scaling });
      expect(await world.refusal()).toMatchObject({
        code: 'STACK_INSTANCE_DISK',
        message: expect.stringContaining('another server'),
      });
      expect(world.instances.rows).toHaveLength(0);
    });

    it('is made where it can, and the ceiling says so', async () => {
      const { instance } = await build({ limits }).ask();
      expect(instance.ceiling?.diskMustHold).toBe(true);
    });

    it('is not looked into otherwise', async () => {
      const { ask, reconcile } = build();
      await ask();
      expect(reconcile).not.toHaveBeenCalled();
    });
  });
});

describe('holding instances to their disk limit', () => {
  const MIB = 1024 * 1024;
  const world = (diskMustHold = true) => {
    const instance = (id: string) => ({
      ...open(id),
      ceiling: { storageMi: 3072, diskMustHold },
    });
    const volumes = [
      { name: 'a', size: '1Gi', storageClass: 'flui-replicated' },
      { name: 'b', size: '5Gi', storageClass: 'flui-local' },
    ];
    const state = {
      nodes: ['server-1'],
      confirms: true,
      down: false,
      instances: [instance('i1')] as object[],
      apps: [app({ stackInstanceId: 'i1', volumes })] as object[],
    };
    const reconcile = jest.fn(
      async (_c: string, limits: { namespace: string; bytes: number }[]) => {
        if (state.down) throw new Error('timeout');
        const tenancies = state.confirms
          ? limits.map((l) => ({ namespace: l.namespace, limitBytes: l.bytes }))
          : [];
        return {
          nodes: state.nodes.map((n) => node(n, { tenancies } as never)),
        };
      },
    );
    const find = async (entity: unknown, query: never) =>
      new MemoryRepository(
        (entity === StackInstanceEntity ? state.instances : state.apps) as [],
      ).find(query);
    const service = new InstanceDiskService(
      { manager: { find } } as never,
      { reconcile } as never,
    );
    const hold = () =>
      service.hold(state.instances[0] as unknown as StackInstanceEntity);
    return { state, service, reconcile, hold, instance };
  };

  it('leaves out the volumes that are disks of their own', async () => {
    const { hold, reconcile } = world();
    expect(await hold()).toBeNull();
    expect(reconcile).toHaveBeenCalledWith('c1', [
      { namespace: 'i-i1', bytes: 2048 * MIB },
    ]);
  });

  it('says when the server did not confirm it, or does not answer', async () => {
    const { hold, state } = world();
    state.confirms = false;
    expect(await hold()).toContain('did not confirm');
    state.down = true;
    expect(await hold()).toContain('does not answer');
  });

  it('claims nothing when it was not asked for', async () => {
    const { hold, reconcile } = world(false);
    expect(await hold()).toBeNull();
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('answers for how things are each time: a volume elsewhere, a server that joined', async () => {
    const { hold, state } = world();
    expect(await hold()).toBeNull();
    const added = { name: 'c', size: '1Gi', storageClass: 'local-path' };
    state.apps.push(
      app({ id: 'b', slug: 'web', stackInstanceId: 'i1', volumes: [added] }),
    );
    expect(await hold()).toContain('the volume c of web');
    state.apps.pop();
    state.nodes.push('server-2');
    expect(await hold()).toContain('2 servers');
    state.nodes.pop();
    expect(await hold()).toBeNull();
  });

  it('checks all those of a cluster in one go', async () => {
    const { service, state, reconcile, instance } = world();
    state.instances.push(
      instance('i2'),
      { ...instance('i3'), state: 'removed' },
      { ...instance('i4'), clusterId: 'c2' },
      { ...instance('i5'), ceiling: { storageMi: 1, diskMustHold: false } },
    );
    state.apps.push(
      app({
        slug: 'web',
        stackInstanceId: 'i2',
        volumes: [{ name: 'c', size: '1Gi' }],
      }),
    );
    const checked = await service.check('c1');
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect([...checked.keys()]).toEqual(['i1', 'i2']);
    expect(checked.get('i1')).toBeNull();
    expect(checked.get('i2')).toContain('the volume c of web');
  });
});

describe('how long one lives when its stack says so', () => {
  const PLACE = { stackId: 's1', clusterId: 'c1' };
  const hoursOf = (at: Date) => Math.round((at.getTime() - Date.now()) / HOUR);

  it('is that long, unless another end is asked for', async () => {
    const { ask, service } = build({ defaults: { hours: 8 } });
    const { instance } = await ask();
    expect(hoursOf(instance.expiresAt)).toBe(8);
    expect(hoursOf((await service.foresee(PLACE)).expiresAt)).toBe(8);
    const expiresAt = new Date(Date.now() + 20 * HOUR);
    const other = await ask({ expiresAt });
    expect(other.instance.expiresAt).toEqual(expiresAt);
  });

  it.each([
    ['this project', { projectLimits: { maxHours: 6 } }],
    ['this installation', { limits: { maxHours: 6 } }],
  ])('is refused above the limit of %s, and never cut', async (of, more) => {
    const { refusal, service } = build({ defaults: { hours: 8 }, ...more });
    const told = await refusal();
    expect(told).toMatchObject({ code: 'STACK_INSTANCE_TOO_LONG' });
    expect(told?.message).toContain(`6 is the limit of ${of}`);
    expect((await service.foresee(PLACE)).blocked).toEqual([
      expect.objectContaining({ message: told?.message }),
    ]);
    expect(
      await refusal({ expiresAt: new Date(Date.now() + 5 * HOUR) }),
    ).toBeNull();
  });

  it('is a day at most for code of another repository, whatever it says', async () => {
    const { ask } = build({ defaults: { hours: 72 } });
    const { instance } = await ask({
      origin: {
        via: 'pull_request',
        pullRequest: { repository: 'acme/shop', number: 9, fork: true },
      },
    });
    expect(hoursOf(instance.expiresAt)).toBe(24);
  });
});

describe('one open to anybody', () => {
  const openToAll = { settings: { signIn: false as const } };
  const PLACE = { stackId: 's1', clusterId: 'c1' };

  it.each([
    ['this installation', {}],
    ['this installation', { projectLimits: { openAddresses: true } }],
    [
      'this project',
      {
        limits: { openAddresses: true },
        projectLimits: { openAddresses: false },
      },
    ],
  ])('is refused while %s does not allow it', async (of, more) => {
    const { refusal, service, instances } = build(more);
    const told = await refusal(openToAll);
    expect(told?.code).toBe('STACK_INSTANCE_OPEN');
    expect(told?.message).toContain(of);
    expect(instances.rows).toEqual([]);
    const plan = await service.foresee({ ...PLACE, signIn: false });
    expect(plan.blocked).toMatchObject([{ message: told?.message }]);
    expect((await service.foresee(PLACE)).blocked).toEqual([]);
  });

  it('is refused also when it is its stack that says so', async () => {
    const { service } = build({ defaults: { signIn: false } });
    const codes = async (more: object) =>
      (await service.foresee({ ...PLACE, ...more })).blocked.map((b) => b.code);
    expect(await codes({})).toEqual(['STACK_INSTANCE_OPEN']);
    expect(await codes({ signIn: true })).toEqual([]);
    expect(await codes({ fork: true })).toEqual([]);
  });

  it('is made where it is allowed, and lasts no longer once it is not', async () => {
    const allowed = build({ limits: { openAddresses: true } });
    expect(await allowed.refusal(openToAll)).toBeNull();
    const end = new Date(Date.now() + 10 * HOUR);
    const there = () =>
      open('a', { ...openToAll, expiresAt: end, createdAt: new Date() });
    const at = (hours: number) => new Date(end.getTime() + hours * HOUR);
    const { service } = build({ instances: [there()] });
    expect((await refused(service.extend('a', at(1))))?.code).toBe(
      'STACK_INSTANCE_OPEN',
    );
    expect(await refused(service.extend('a', at(-1)))).toBeNull();
    const still = build({
      limits: { openAddresses: true },
      instances: [there()],
    });
    expect(await refused(still.service.extend('a', at(1)))).toBeNull();
  });
});
