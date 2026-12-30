jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import {
  RESTORE_IDLE_MS,
  RESTORE_LIMIT_MS,
  RestoreProgressService,
} from './restore-progress.service';

const laying = (restartCount = 0) => ({
  metadata: { name: 'db-0' },
  status: {
    phase: 'Pending',
    initContainerStatuses: [
      { name: 'restore', ready: false, restartCount, state: { running: {} } },
    ],
  },
});
const answering = {
  metadata: { name: 'db-0' },
  status: { conditions: [{ type: 'Ready', status: 'True' }] },
};

function build() {
  let now = 1_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  const world = {
    pods: [laying()] as unknown[] | Error,
    writes: true as boolean | Error,
    has: 'FLUI_NOTHING',
  };
  const execInPod = jest.fn(async (...args: unknown[]) => {
    if (world.writes instanceof Error) throw world.writes;
    if (`${args[4]}`.includes('pg_control')) return world.has;
    return world.writes ? '/data/base/1/2\n' : '';
  });
  const repo = (row: unknown) => ({ findOne: async () => row }) as never;
  const service = new RestoreProgressService(
    repo({
      id: 'app-1',
      slug: 'db',
      clusterId: 'c1',
      k8sNamespace: 'p-1',
      volumes: [{ mountPath: '/data' }],
    }),
    repo({ kubeconfigEncrypted: 'x' }),
    { decrypt: () => 'kc' } as never,
    {
      listPodsByLabel: async () => {
        if (world.pods instanceof Error) throw world.pods;
        return world.pods;
      },
      execInPod,
    } as never,
  );
  const look = service.follow('app-1');
  return {
    world,
    service,
    execInPod,
    after: (ms: number) => {
      now += ms;
      return look();
    },
  };
}

afterEach(() => jest.restoreAllMocks());

describe('how long a restore is waited for', () => {
  it('goes on as long as the data is being written, whatever its size', async () => {
    const { after } = build();
    for (let hour = 1; hour < 12; hour++) {
      expect(await after(3_600_000)).toEqual({ ready: false, stopped: null });
    }
  });

  it('ends at some point all the same', async () => {
    const { after } = build();
    expect((await after(RESTORE_LIMIT_MS)).stopped).toMatch(/12 hours/);
  });

  it('ends when nothing is written any more', async () => {
    const { after, world } = build();
    await after(1);
    world.writes = false;
    expect((await after(RESTORE_IDLE_MS - 1)).stopped).toBeNull();
    expect((await after(60_000)).stopped).toMatch(/Nothing of it changed/);
  });

  it.each<[string, (world: ReturnType<typeof build>['world']) => void]>([
    [
      'the cluster does not answer',
      (world) => (world.pods = new Error('no answer')),
    ],
    [
      'nobody can look inside it',
      (world) => (world.writes = new Error('no answer')),
    ],
  ])('does not count the time in which %s', async (_what, breaks) => {
    const { after, world } = build();
    await after(1);
    breaks(world);
    for (let minute = 0; minute < 90; minute++) {
      expect((await after(60_000)).stopped).toBeNull();
    }
    world.pods = [laying()];
    world.writes = false;
    for (let minute = 0; minute < 29; minute++) {
      expect((await after(60_000)).stopped).toBeNull();
    }
    expect((await after(60_000)).stopped).toMatch(/Nothing of it changed/);
  });

  it('ends at once when the database starts over and over', async () => {
    const { after, world } = build();
    world.pods = [laying(3)];
    expect((await after(1)).stopped).toMatch(/over and over/);
  });

  const beside = (restartCount: number) => ({
    name: 'flui-binlog-shipper',
    ready: true,
    restartCount,
    state: { running: {} },
  });

  it('goes on when what runs beside the database starts over', async () => {
    const { after, world } = build();
    const pod = laying();
    world.pods = [
      { ...pod, status: { ...pod.status, containerStatuses: [beside(7)] } },
    ];
    expect(await after(1)).toEqual({ ready: false, stopped: null });
  });

  it('is over when the database answers, however often it started before', async () => {
    const { after, world } = build();
    const db = { name: 'db', ready: true, restartCount: 4, state: {} };
    world.pods = [
      {
        ...answering,
        status: { ...answering.status, containerStatuses: [db] },
      },
    ];
    expect(await after(1)).toEqual({ ready: true, stopped: null });
  });

  it('asks the container that lays the data down, then the database', async () => {
    const { after, world, execInPod } = build();
    await after(1);
    world.pods = [answering];
    expect((await after(60_000)).ready).toBe(true);
    const asked = (execInPod.mock.calls as unknown[][]).map((c) => c[3]);
    expect(asked).toEqual(['restore', 'db']);
  });
});

describe('whether a new database may have its data', () => {
  const init = (state: object, ready = false) => ({
    metadata: { name: 'db-0' },
    status: {
      initContainerStatuses: [
        { name: 'restore', ready, restartCount: 0, state },
      ],
    },
  });

  beforeEach(() =>
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((f: () => void) => setImmediate(f)) as never),
  );

  it.each<[string, unknown[]]>([
    ['it is being laid down', [init({ running: {} })]],
    [
      'laying it down fails',
      [init({ waiting: { reason: 'CrashLoopBackOff' } })],
    ],
  ])('is certain that it does not when %s', async (_what, pods) => {
    const { world, service } = build();
    world.pods = pods;
    expect(await service.mayHaveData('app-1')).toBe(false);
  });

  it.each<[string, unknown[]]>([
    ['it answers', [answering]],
    ['it is laid down and the database is starting', [init({}, true)]],
    ['it waits for its image', [init({ waiting: { reason: 'Pulling' } })]],
    ['it is on no server now', []],
  ])('is not when %s', async (_what, pods) => {
    const { world, service } = build();
    world.pods = pods;
    expect(await service.mayHaveData('app-1')).toBe(true);
  });

  it('is not when it was only passing by', async () => {
    const { world, service } = build();
    const looks = [[init({ running: {} })], [answering]];
    Object.defineProperty(world, 'pods', { get: () => looks.shift() });
    expect(await service.mayHaveData('app-1')).toBe(true);
  });

  const main = (state: object) => ({
    metadata: { name: 'db-0' },
    status: {
      containerStatuses: [{ name: 'db', ready: false, restartCount: 0, state }],
    },
  });

  it('is certain that it does not when the database lays it down itself and is not done', async () => {
    const { world, service } = build();
    world.pods = [main({ running: {} })];
    expect(await service.mayHaveData('app-1')).toBe(false);
    world.has = '';
    expect(await service.mayHaveData('app-1')).toBe(true);
    world.writes = new Error('no answer');
    expect(await service.mayHaveData('app-1')).toBe(true);
  });

  it.each<[string, unknown[]]>([
    ['it was never on a server', []],
    ['its image never came', [main({ waiting: { reason: 'Pulling' } })]],
  ])('of one that never came up, is certain when %s', async (_what, pods) => {
    const { world, service } = build();
    world.pods = pods;
    expect(await service.mayHaveData('app-1', false)).toBe(false);
    expect(await service.mayHaveData('app-1', true)).toBe(true);
  });

  it('is not known when nobody can look', async () => {
    const { world, service } = build();
    world.pods = new Error('no answer');
    await expect(service.mayHaveData('app-1')).rejects.toThrow('no answer');
  });
});
