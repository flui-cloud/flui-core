jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ClusterCapacityError } from '../../catalog/utils/cluster-capacity.error';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { LoadNotSeenError } from '../services/continuous-backup-engine.interface';
import { RunDbRestoreProcessor } from './run-db-restore.processor';

const AT = new Date('2026-09-26T21:20:00Z');

interface World {
  engine?: Record<string, unknown>;
  access?: Record<string, unknown>;
  pooler?: () => Promise<unknown>;
  /** What an earlier worker left. */
  standing?: Record<string, unknown>;
  dropped?: number;
  look?: () => Promise<{ ready: boolean; stopped: string | null }>;
  target?: Date;
  installed?: string;
  /** The one the restore wrote down that it created. */
  created?: string;
  mayHaveData?: () => Promise<boolean>;
}

function build(world: World = {}) {
  const calls: string[] = [];
  const job: Record<string, any> = {
    id: 'rj-1',
    status: world.standing ? 'restoring' : 'pending',
    artifactId: 'art-1',
    userId: 'u1',
    sourceDestinationId: 'dest-1',
    recoveryTargetTime: world.target ?? null,
    targetSelector: { newInstall: { name: 'restored', clusterId: 'c1' } },
    ...(world.created
      ? { previewResult: { createdInstallId: world.created } }
      : {}),
  };
  const down = { rows: false, installs: false, lookups: false, marks: false };
  const on: { made?: () => void; marked?: () => void; step?: () => void } = {};
  const operation: Record<string, any> = {};
  const made: Array<Record<string, any>> = world.standing
    ? [{ id: 'inst-0', applicationIds: ['app-0'], ...world.standing }]
    : [];
  const artifact = {
    id: 'art-1',
    engine: 'postgres',
    engineClass: 'database',
    engineRef: '20260926-211800F',
    createdAt: new Date('2026-09-26T21:18:07Z'),
    manifestSummary: { applicationId: 'src-1' },
    locations: [{ role: 'primary', destinationId: 'dest-1' }],
  };
  const engine = {
    engine: 'postgres',
    catalogSlug: 'postgresql',
    restoreEnvPrefix: 'FLUI_PG_',
    replaysToEndWithoutTarget: true,
    info: jest.fn(async () => ({
      latestLabel: artifact.engineRef,
      oldestRecoverable: artifact.createdAt.toISOString(),
      newestRecoverable: '2026-09-26T21:22:36.000Z',
      backupCount: 1,
    })),
    buildRestoreEnv: jest.fn().mockReturnValue({}),
    identityEnv: jest.fn().mockReturnValue({}),
    lastChangeOf: jest.fn(async () => ({
      at: artifact.createdAt,
      beforeCopy: true,
    })),
    reconcileAfterRestore: jest.fn(async () => {
      calls.push('primary');
    }),
    ...world.engine,
  };
  const access = {
    forget: jest.fn(async (prefix: string, id: string) => {
      if (prefix === 'FLUI_PG_') calls.push(`forget ${id}`);
    }),
    restart: jest.fn(async () => null),
    ...world.access,
  };
  const installer = {
    install: jest.fn(async (...args: any[]) => {
      const install = {
        id: `inst-${made.length + 1}`,
        status: world.installed ?? CatalogInstallStatus.RUNNING,
        applicationIds: [`app-${made.length + 1}`],
        restored: args[5],
      };
      made.push(install);
      return { install };
    }),
    uninstall: jest.fn(async (id: string) => {
      calls.push(`uninstall ${id}`);
      made.find((i) => i.id === id).status = CatalogInstallStatus.UNINSTALLING;
    }),
  };
  const standing = () =>
    made.filter(
      (i) => i.restored?.job && i.status !== CatalogInstallStatus.UNINSTALLING,
    );
  const answers = (what: keyof typeof down) => {
    if (down[what]) throw new Error('connect ECONNREFUSED');
  };
  const row =
    (target: Record<string, any>) =>
    async (_id: string, patch: Record<string, unknown>) => {
      answers('rows');
      Object.assign(target, patch);
    };
  const processor = new RunDbRestoreProcessor(
    {
      update: jest.fn(async (id: string, patch: Record<string, unknown>) => {
        if (patch.currentStep) on.step?.();
        await row(operation)(id, patch);
      }),
    } as never,
    { findOne: async () => ({ id: 'src-1', env: [] }) } as never,
    {
      findOne: async ({ where }: any) => {
        answers('lookups');
        return made.find((i) => i.id === where.id);
      },
      find: async () => {
        answers('installs');
        const found = [...standing()].reverse();
        on.made?.();
        return found;
      },
      update: async (id: string, patch: object) => {
        on.marked?.();
        answers('marks');
        Object.assign(
          made.find((i) => i.id === id),
          patch,
        );
      },
    } as never,
    { findOne: async () => null } as never,
    {
      findById: async () => {
        answers('rows');
        return { ...job };
      },
      update: row(job),
    } as never,
    {
      findArtifact: async () => artifact,
      findLatestDbArtifactForApp: async () => artifact,
    } as never,
    { findById: async () => ({ id: 'dest-1' }) } as never,
    { forEngine: () => engine } as never,
    {
      findPublishedBySlug: async () => ({
        manifest: {
          metadata: { name: 'PostgreSQL' },
          spec: {
            type: 'building-block',
            image: {
              repository: 'ghcr.io/flui-cloud/flui-postgres',
              tag: '17',
            },
            env: [{ name: 'FLUI_PG_RESTORE' }],
          },
        },
      }),
    } as never,
    installer as never,
    { bringUp: world.pooler ?? (async () => ({ routed: true })) } as never,
    access as never,
    world.look || world.mayHaveData
      ? ({
          follow: () =>
            world.look ?? (async () => ({ ready: true, stopped: null })),
          mayHaveData: world.mayHaveData ?? (async () => false),
        } as never)
      : undefined,
  );
  const queued = {
    data: {
      restoreJobId: 'rj-1',
      operationId: 'op-1',
      timesDropped: world.dropped,
    },
    update: jest.fn(async (data: any) => {
      queued.data = data;
    }),
    retry: jest.fn(async () => undefined),
  };
  const run = () =>
    processor.handle(queued as never).catch((e: Error) => e.message);
  const dropped = () => processor.takenUpAgain(queued as never);
  const giveUp = async () => {
    await dropped();
    await run();
  };
  return {
    run,
    dropped,
    giveUp,
    down,
    on,
    queued,
    calls,
    job,
    operation,
    engine,
    installer,
    made,
    access,
  };
}

const failing = (message: string) =>
  jest.fn(async () => {
    throw new Error(message);
  });

afterEach(() => jest.restoreAllMocks());

describe('a restore that fails, wherever it does', () => {
  it.each<[string, World]>([
    [
      'its data never becomes a primary',
      { engine: { reconcileAfterRestore: failing('It broke off') } },
    ],
    [
      'it stops moving',
      { look: async () => ({ ready: false, stopped: 'It broke off' }) },
    ],
  ])('takes back the keys and what it made: %s', async (_what, world) => {
    const t = build(world);
    expect(await t.run()).toMatch(/It broke off.*is being removed/s);
    expect(t.calls).toEqual(['forget inst-1', 'uninstall inst-1']);
    expect(t.job.status).toBe('failed');
    expect(t.operation.status).toBe('FAILED');
  });

  it('does so also when the install never ends', async () => {
    let now = Date.parse('2026-12-27T10:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => (now += 600_000));
    const t = build({ installed: CatalogInstallStatus.INSTALLING });
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((f: () => void) => setImmediate(f)) as never);
    expect(await t.run()).toMatch(/is being removed/);
    expect(t.calls).toEqual(['forget inst-1', 'uninstall inst-1']);
  });

  it('does so when Flui was stopped too often', async () => {
    const t = build({ standing: { restored: { job: 'rj-1' } }, dropped: 5 });
    await t.giveUp();
    expect(t.calls).toEqual(['forget inst-0', 'uninstall inst-0']);
    expect(t.job).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringMatching(/too many times.*is being removed/),
    });
  });

  it('leaves the reason as it is when nothing had been created', async () => {
    const t = build();
    t.installer.install.mockRejectedValue(new Error('No room for it'));
    expect(await t.run()).toBe('No room for it');
    expect(t.calls).toEqual([]);
  });

  it('says how to go on when the cluster is short of memory', async () => {
    const t = build();
    t.installer.install.mockRejectedValue(
      new ClusterCapacityError('Not enough capacity.', 'PostgreSQL'),
    );
    expect(await t.run()).toMatch(/^Not enough capacity\. .*`--force`/);
    expect(t.calls).toEqual([]);
  });
});

describe('a restore whose data is back', () => {
  it.each<[string, World]>([
    ['the restart', { access: { restart: failing('no answer') } }],
    ['the keys', { access: { forget: failing('no answer') } }],
    ['the pooler', { pooler: failing('no answer') }],
  ])('is never a failure: %s', async (_what, world) => {
    const t = build(world);
    expect(await t.run()).toBeUndefined();
    expect(t.job.status).toBe('completed');
    expect(t.job.previewResult.warning).toMatch(/data is back/);
    expect(t.installer.uninstall).not.toHaveBeenCalled();
  });

  it('says so when the pooler could not be set up', async () => {
    const t = build({
      pooler: async () => ({ routed: false, reason: 'its role is missing' }),
    });
    await t.run();
    expect(t.job.previewResult.warning).toMatch(/pooler.*its role is missing/);
  });

  const back = { restored: { job: 'rj-1', loaded: true }, status: 'RUNNING' };

  it('is not restored again when it is taken up again', async () => {
    const t = build({ standing: back });
    await t.run();
    expect(t.engine.reconcileAfterRestore).not.toHaveBeenCalled();
    expect(t.calls).toEqual(['forget inst-0']);
    expect(t.job.status).toBe('completed');
  });

  it('is kept when Flui was stopped too often', async () => {
    const t = build({ standing: back, dropped: 5 });
    await t.giveUp();
    expect(t.installer.uninstall).not.toHaveBeenCalled();
    expect(t.job.status).toBe('completed');
    expect(t.job.previewResult).toMatchObject({
      createdInstallId: 'inst-0',
      warning: expect.stringMatching(/data is back.*too many times/),
    });
    expect(t.job.previewResult.warning).not.toMatch(/Deploy it again/);
    expect(t.calls).toEqual(['forget inst-0']);
    expect(t.access.restart).toHaveBeenCalled();
  });
});

it('waits for a database for as long as it moves on', async () => {
  let looks = 0;
  jest
    .spyOn(global, 'setTimeout')
    .mockImplementation(((f: () => void) => setImmediate(f)) as never);
  const t = build({
    look: async () => ({ ready: ++looks > 50, stopped: null }),
  });
  await t.run();
  expect(looks).toBeGreaterThan(50);
  expect(t.job.status).toBe('completed');
});

it('restores all there is when the log ends before the moment, however late that shows', async () => {
  let first = true;
  const t = build({
    target: AT,
    engine: {
      endedBeforeTarget: jest.fn(async () => true),
      reconcileAfterRestore: jest.fn(async () => {
        if (!first) return;
        first = false;
        throw new Error('It went down');
      }),
    },
  });
  expect(await t.run()).toBeUndefined();
  expect(t.calls).toEqual([
    'forget inst-1',
    'uninstall inst-1',
    'forget inst-2',
  ]);
  expect(t.job.status).toBe('completed');
  expect(t.job.previewResult).toMatchObject({
    createdInstallId: 'inst-2',
    warning: expect.stringMatching(/nothing from the moment you chose on/),
  });
});

describe('two copies of Flui that carry one restore', () => {
  const overtaken = (t: ReturnType<typeof build>) => {
    t.job.turn = 'another';
    t.job.status = 'restoring';
  };

  it.each(['fails', 'ends'])(
    'the one that was overtaken leaves everything to the other: it %s',
    async (how) => {
      const t = build();
      t.engine.reconcileAfterRestore = jest.fn(async () => {
        overtaken(t);
        if (how === 'fails') throw new Error('It broke off');
      });
      expect(await t.run()).toBeUndefined();
      expect(t.calls).toEqual([]);
      expect(t.job.status).toBe('restoring');
      expect(t.access.restart).not.toHaveBeenCalled();
    },
  );

  it('asks before it loads a dump whether it still has its turn', async () => {
    const loadIntoRestored = jest.fn(
      async (_id: string, _s: unknown, assertCurrent: () => Promise<void>) => {
        overtaken(t);
        await assertCurrent();
        return 1;
      },
    );
    const t = build({
      engine: { loadIntoRestored, reconcileAfterRestore: undefined },
    });
    expect(await t.run()).toBeUndefined();
    expect(loadIntoRestored).toHaveBeenCalled();
    expect(t.calls).toEqual([]);
  });

  it('removes the one it did not go on with', async () => {
    const t = build();
    t.engine.reconcileAfterRestore = jest.fn(async () => {
      t.made.unshift({
        id: 'inst-9',
        applicationIds: [],
        status: 'RUNNING',
        restored: { job: 'rj-1' },
      });
    });
    await t.run();
    expect(t.calls).toContain('uninstall inst-9');
    expect(t.job.status).toBe('completed');
  });
});

const soon = () =>
  jest
    .spyOn(global, 'setTimeout')
    .mockImplementation(((f: () => void) => setImmediate(f)) as never);

describe('when the database of Flui does not answer', () => {
  it.each(['rows', 'installs'] as const)(
    'nothing is given up, and it ends once it is back: %s',
    async (what) => {
      soon();
      const t = build();
      t.engine.reconcileAfterRestore = jest.fn(async () => {
        t.down[what] = true;
        throw new Error('It broke off');
      });
      expect(await t.run()).toMatch(/ECONNREFUSED/);
      expect(t.job.status).toBe('restoring');

      await t.dropped();
      expect(t.queued.retry).toHaveBeenCalledTimes(1);

      t.down[what] = false;
      t.engine.reconcileAfterRestore = jest.fn(async () => {
        throw new Error('It broke off');
      });
      expect(await t.run()).toMatch(/It broke off.*is being removed/s);
      expect(t.job.status).toBe('failed');
      expect(t.installer.install).toHaveBeenCalledTimes(1);
      expect(t.calls).toEqual(['forget inst-1', 'uninstall inst-1']);
    },
  );

  it('one that failed ends as it was, and is not restored again', async () => {
    soon();
    const t = build({ engine: { reconcileAfterRestore: failing('Broke') } });
    const remove = t.installer.uninstall.getMockImplementation();
    t.installer.uninstall.mockImplementation(async (id: string) => {
      await remove(id);
      t.down.rows = true;
    });
    expect(await t.run()).toMatch(/ECONNREFUSED/);
    t.down.rows = false;
    expect(await t.run()).toMatch(/Broke/);
    expect(t.job.status).toBe('failed');
    expect(t.operation.status).toBe('FAILED');
    expect(t.installer.install).toHaveBeenCalledTimes(1);
  });
});

describe('when the new database is deleted meanwhile', () => {
  const said = /was deleted while it was being restored/;

  it('ends at once', async () => {
    soon();
    let looks = 0;
    const t = build({
      look: async () => {
        t.made[0].status = CatalogInstallStatus.UNINSTALLING;
        return ++looks > 5
          ? { ready: false, stopped: 'Nothing of it changed' }
          : { ready: false, stopped: null };
      },
    });
    expect(await t.run()).toMatch(said);
    expect(looks).toBe(1);
    expect(t.job.status).toBe('failed');
    expect(t.installer.install).toHaveBeenCalledTimes(1);
    expect(t.installer.uninstall).not.toHaveBeenCalled();
  });

  it('ends at once also while its changes are replayed', async () => {
    let stop: string | null = null;
    const t = build({
      look: async () => ({ ready: true, stopped: null }),
      engine: {
        reconcileAfterRestore: jest.fn(
          async (_id: string, stopped: () => Promise<string | null>) => {
            t.made[0].status = CatalogInstallStatus.UNINSTALLING;
            stop = await stopped();
            throw new Error(stop);
          },
        ),
      },
    });
    expect(await t.run()).toMatch(said);
    expect(stop).toMatch(said);
  });

  it('is not taken for deleted when Flui could not look it up', async () => {
    soon();
    let looks = 0;
    const t = build({
      look: async () => {
        t.down.lookups = ++looks < 3;
        return { ready: looks >= 3, stopped: null };
      },
    });
    expect(await t.run()).toBeUndefined();
    expect(t.job.status).toBe('completed');
  });

  it('does not take what its log says for a reason to make another', async () => {
    const t = build({
      target: AT,
      engine: {
        endedBeforeTarget: jest.fn(async () => true),
        reconcileAfterRestore: jest.fn(async () => {
          t.made[0].status = CatalogInstallStatus.UNINSTALLING;
          throw new Error('It went down');
        }),
      },
    });
    expect(await t.run()).toMatch(said);
    expect(t.installer.install).toHaveBeenCalledTimes(1);
  });

  it('is not a restore that succeeded, even when the data was back', async () => {
    const t = build({
      access: {
        restart: jest.fn(async () => {
          t.made[0].status = CatalogInstallStatus.UNINSTALLING;
          return null;
        }),
      },
    });
    expect(await t.run()).toMatch(said);
    expect(t.job.status).toBe('failed');
  });

  it('is still known as the one it made after it was taken up again', async () => {
    let known: unknown;
    const t = build({
      standing: { restored: { job: 'rj-1' }, status: 'RUNNING' },
      target: new Date('2026-09-26T21:40:00Z'),
      look: async () => {
        known = t.job.previewResult;
        return { ready: true, stopped: null };
      },
    });
    await t.run();
    expect(known).toMatchObject({
      createdInstallId: 'inst-0',
      warning: expect.stringMatching(/before the moment/),
    });
  });

  it.each<[string, World]>([
    [
      'it is going',
      { standing: { restored: { job: 'rj-1' }, status: 'UNINSTALLING' } },
    ],
    ['it is gone', {}],
  ])('is not made again when it is taken up again: %s', async (_w, world) => {
    const t = build({ ...world, created: 'inst-0' });
    expect(await t.run()).toMatch(said);
    expect(t.job.status).toBe('failed');
    expect(t.installer.install).not.toHaveBeenCalled();
  });
});

it('leaves the database an earlier version of Flui was restoring, and says what to do with it', async () => {
  const t = build({
    created: 'inst-0',
    standing: { status: 'RUNNING', displayName: 'shop-back' },
  });
  const said = await t.run();
  expect(said).toMatch(/Flui was updated.*"shop-back"/s);
  expect(said).toMatch(/may still hold the keys of the backup storage/);
  expect(said).toMatch(/Check its data.*keep it or delete it/s);
  expect(t.job.status).toBe('failed');
  expect(t.calls).toEqual(['forget inst-0']);
  expect(t.installer.install).not.toHaveBeenCalled();
});

describe('what a restore said when its data was back', () => {
  const quiet = 'Its subscriptions were turned off.';

  it('is written down before anything says that the data is back', async () => {
    let known: unknown;
    const t = build({
      engine: { reconcileAfterRestore: jest.fn(async () => quiet) },
    });
    t.on.marked = () => (known = t.job.previewResult?.warning);
    await t.run();
    expect(known).toBe(quiet);
    expect(t.job.previewResult.warning).toBe(quiet);
  });

  it.each<[string, World, RegExp]>([
    [
      'its subscriptions',
      { engine: { reconcileAfterRestore: jest.fn(async () => quiet) } },
      /^Its subscriptions were turned off\.$/,
    ],
    [
      'a dump without tables',
      { engine: { loadIntoRestored: jest.fn(async () => ({ tables: 0 })) } },
      /^This backup holds no tables[^.]*\.$/,
    ],
  ])('is still said by the one that ends it: %s', async (_w, world, said) => {
    soon();
    const t = build({
      ...world,
      pooler: async () => {
        t.down.rows = !t.queued.retry.mock.calls.length;
        return { routed: true };
      },
    });
    expect(await t.run()).toMatch(/could not be written down/);
    await t.dropped();
    t.down.rows = false;
    expect(await t.run()).toBeUndefined();
    expect(t.job.status).toBe('completed');
    expect(t.job.previewResult.warning).toMatch(said);
  });

  it('is joined to what comes after it, and said once', async () => {
    const t = build({
      standing: { restored: { job: 'rj-1', loaded: true }, status: 'RUNNING' },
      pooler: async () => ({ routed: false, reason: 'its role is missing' }),
    });
    t.job.previewResult = { warning: quiet, restoresTo: 'then' };
    await t.run();
    expect(t.job.previewResult).toMatchObject({
      restoresTo: 'then',
      warning: expect.stringMatching(
        /^Its subscriptions were turned off\. The data is back, but.*its role is missing\.$/,
      ),
    });
  });
});

describe('a database whose data arrived', () => {
  it.each([1, 3])(
    'is kept when that could not be written down %i times',
    async (times) => {
      soon();
      const t = build();
      let tries = 0;
      t.on.marked = () => (t.down.marks = ++tries <= times);
      expect(await t.run()).toBeUndefined();
      expect(t.installer.uninstall).not.toHaveBeenCalled();
      expect(t.job.status).toBe('completed');
      expect(t.job.previewResult.warning).toBeUndefined();
    },
  );

  it('is kept however long that cannot be written down, and is not restored twice', async () => {
    soon();
    const loadIntoRestored = jest.fn(async () => ({ tables: 0 }));
    const t = build({ engine: { loadIntoRestored } });
    t.down.marks = true;
    for (let n = 0; n < 8; n++) {
      expect(await t.run()).toMatch(/could not be written down/);
      await t.dropped();
    }
    expect(t.job.status).toBe('restoring');
    t.down.marks = false;
    expect(await t.run()).toBeUndefined();
    expect(t.job.status).toBe('completed');
    expect(t.job.previewResult.warning).toMatch(/holds no tables/);
    expect(t.made[0].restored.loaded).toBe(true);
    expect(loadIntoRestored).toHaveBeenCalledTimes(1);
    expect(t.installer.uninstall).not.toHaveBeenCalled();
  });

  const running = {
    restored: { job: 'rj-1' },
    status: 'RUNNING',
    displayName: 'shop-back',
  };

  it.each<[string, World, object]>([
    ['its files may be there', { mayHaveData: async () => true }, {}],
    [
      'nobody could look',
      {
        mayHaveData: async () => {
          throw new Error('no answer');
        },
      },
      {},
    ],
    [
      'a dump was being loaded',
      { engine: { loadIntoRestored: jest.fn(async () => ({ tables: 1 })) } },
      { loading: 'inst-0' },
    ],
  ])('is not removed by a guess: %s', async (_what, world, preview) => {
    const t = build({ ...world, standing: running, dropped: 5 });
    t.job.previewResult = { createdInstallId: 'inst-0', ...preview };
    await t.giveUp();
    expect(t.installer.uninstall).not.toHaveBeenCalled();
    expect(t.calls).toEqual(['forget inst-0']);
    expect(t.job.status).toBe('failed');
    expect(t.job.errorMessage).toMatch(
      /too many times.*"shop-back" is still there.*may have the data.*keys of the backup storage/s,
    );
  });

  it.each<[string, World]>([
    ['its files are not there', { mayHaveData: async () => false }],
    [
      'no dump was ever loaded',
      { engine: { loadIntoRestored: jest.fn(async () => ({ tables: 1 })) } },
    ],
  ])('is another one than this, which is removed: %s', async (_w, world) => {
    const t = build({ ...world, standing: running, dropped: 5 });
    await t.giveUp();
    expect(t.calls).toEqual(['forget inst-0', 'uninstall inst-0']);
  });

  it('is not removed because a second load of its dump did not even start', async () => {
    const t = build({
      standing: running,
      engine: { loadIntoRestored: failing('The storage did not answer') },
    });
    t.job.previewResult = { createdInstallId: 'inst-0', loading: 'inst-0' };
    expect(await t.run()).toMatch(
      /did not answer.*"shop-back" is still there.*may have the data/s,
    );
    expect(t.installer.uninstall).not.toHaveBeenCalled();
  });

  it.each([
    [{ tables: 4 }, null],
    [{ tables: 4, left: 'Not all: v.' }, /^Not all: v\.$/],
    [{ tables: 0 }, /holds no tables/],
  ])(
    'is not loaded again when its job says that it was: %o',
    async (done, said) => {
      const loadIntoRestored = jest.fn(async () => ({ tables: 1 }));
      const loadedAlready = jest.fn(async () => done);
      const t = build({
        standing: running,
        engine: { loadIntoRestored, loadedAlready },
      });
      t.job.previewResult = { createdInstallId: 'inst-0', loading: 'inst-0' };
      expect(await t.run()).toBeUndefined();
      expect(loadedAlready).toHaveBeenCalledWith('app-0', '20260926-211800F');
      expect(loadIntoRestored).not.toHaveBeenCalled();
      expect(t.job.status).toBe('completed');
      if (said) expect(t.job.previewResult.warning).toMatch(said);
      else expect(t.job.previewResult.warning).toBeUndefined();
    },
  );

  it.each<[string, () => Promise<null>]>([
    ['nothing says so', async () => null],
    [
      'nobody could look',
      async () => {
        throw new Error('no answer');
      },
    ],
  ])('is loaded again when %s, and it is told', async (_w, loadedAlready) => {
    const t = build({
      standing: running,
      engine: {
        loadIntoRestored: jest.fn(async () => ({
          tables: 1,
          left: 'Not all.',
        })),
        loadedAlready,
      },
    });
    t.job.previewResult = { createdInstallId: 'inst-0', loading: 'inst-0' };
    expect(await t.run()).toBeUndefined();
    expect(t.job.previewResult.warning).toContain('Not all.');
    expect(t.job.previewResult.warning).toMatch(
      /loaded a second time.*written in the new database in between/,
    );
  });

  it.each<[string, World]>([
    [
      'the cluster did not answer for too long',
      { look: async () => ({ ready: false, stopped: 'It was not done.' }) },
    ],
    [
      'it did not become a primary',
      { engine: { reconcileAfterRestore: failing('It broke off') } },
    ],
    ['its install was given up', { installed: CatalogInstallStatus.FAILED }],
  ])('is not removed because %s', async (_what, world) => {
    const t = build({ ...world, mayHaveData: async () => true });
    expect(await t.run()).toMatch(/is still there.*may have the data/s);
    expect(t.installer.uninstall).not.toHaveBeenCalled();
  });

  it('is asked whether it ever came up', async () => {
    const mayHaveData = jest.fn(async (..._a: unknown[]) => false);
    await build({
      installed: CatalogInstallStatus.FAILED,
      mayHaveData,
    }).run();
    expect(mayHaveData).toHaveBeenCalledWith('app-1', false);
  });

  it('is certain not to be there when it said itself why', async () => {
    const mayHaveData = jest.fn(async () => true);
    const t = build({
      installed: CatalogInstallStatus.FAILED,
      mayHaveData,
      engine: { restoreRefused: async () => ({ said: 'It is damaged.' }) },
    });
    expect(await t.run()).toMatch(/It is damaged\..*is being removed/s);
    expect(mayHaveData).not.toHaveBeenCalled();
  });

  it('is not certain not to be there once a later start laid it down', async () => {
    const said = [{ said: 'It is damaged.' }, 'laid', null];
    let looks = 0;
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((f: () => void) => setImmediate(f)) as never);
    const t = build({
      mayHaveData: async () => true,
      look: async () => ({
        ready: false,
        stopped: ++looks > 2 ? 'Nothing of it changed.' : null,
      }),
      engine: { restoreRefused: async () => said.shift() ?? null },
    });
    const ended = await t.run();
    expect(ended).toMatch(/Nothing of it changed\..*is still there/s);
    expect(ended).not.toMatch(/damaged/);
    expect(t.installer.uninstall).not.toHaveBeenCalled();
  });

  it('takes away what its load left only once that is written down', async () => {
    const seen: unknown[] = [];
    const t = build({
      engine: {
        loadIntoRestored: jest.fn(async () => ({ tables: 1 })),
        forgetLoad: jest.fn(async () => {
          seen.push(t.made[0].restored.loaded);
          throw new Error('no answer');
        }),
      },
    });
    expect(await t.run()).toBeUndefined();
    expect(seen).toEqual([true]);
    expect(t.job.status).toBe('completed');
    expect(t.job.previewResult.warning).toBeUndefined();
  });

  it('is not removed when nobody saw how its load ended', async () => {
    const t = build({
      engine: {
        loadIntoRestored: jest.fn(async () => {
          throw new LoadNotSeenError('The cluster did not answer');
        }),
      },
    });
    expect(await t.run()).toMatch(/did not answer\..*is still there/s);
    expect(t.installer.uninstall).not.toHaveBeenCalled();
  });

  it('is not certain when it only broke off for a reason that is known', async () => {
    const t = build({
      installed: CatalogInstallStatus.FAILED,
      mayHaveData: async () => true,
      engine: { restoreFailure: async () => 'The storage went away.' },
    });
    expect(await t.run()).toMatch(/The storage went away\..*is still there/s);
  });

  it('says that a dump is being loaded before it is', async () => {
    let known: unknown;
    const t = build({
      engine: {
        loadIntoRestored: jest.fn(async () => {
          known = t.job.previewResult?.loading;
          return 1;
        }),
      },
    });
    await t.run();
    expect(known).toBe('inst-1');
  });

  it('is not lost to a step that could not be written down', async () => {
    const t = build({
      engine: { loadIntoRestored: jest.fn(async () => ({ tables: 1 })) },
    });
    t.on.step = () => {
      throw new Error('connect ECONNREFUSED');
    };
    expect(await t.run()).toBeUndefined();
    expect(t.job.status).toBe('completed');
    expect(t.job.previewResult.warning).toBeUndefined();
  });
});

describe('a restore that cannot be brought to an end', () => {
  const left = (loaded: boolean) => ({
    standing: {
      restored: { job: 'rj-1', loaded },
      status: 'RUNNING',
      displayName: 'shop-back',
    },
    dropped: 100,
  });

  it.each([
    [true, /data is back in the new database "shop-back".*keys/s],
    [false, /new database "shop-back" is still there.*keys/s],
  ])('ends, and says what it leaves: %s', async (loaded, said) => {
    const t = build(left(loaded));
    await t.dropped();
    expect(t.queued.retry).not.toHaveBeenCalled();
    expect(t.job.status).toBe('failed');
    expect(t.job.errorMessage).toMatch(said);
    expect(t.operation.status).toBe('FAILED');
    expect(t.installer.uninstall).not.toHaveBeenCalled();
  });

  it('names also the one that an earlier version of Flui made', async () => {
    const t = build({
      created: 'inst-0',
      standing: { status: 'RUNNING', displayName: 'shop-back' },
      dropped: 100,
    });
    await t.dropped();
    expect(t.job.errorMessage).toMatch(/"shop-back" is still there/);
  });

  it('goes on when not even that can be written down', async () => {
    const t = build(left(false));
    t.down.installs = true;
    await t.dropped();
    expect(t.job.status).toBe('restoring');
    expect(t.queued.retry).toHaveBeenCalledTimes(1);
  });

  it('waits longer each time', async () => {
    const waited: number[] = [];
    jest.spyOn(global, 'setTimeout').mockImplementation(((
      f: () => void,
      ms: number,
    ) => {
      waited.push(ms);
      setImmediate(f);
    }) as never);
    for (const dropped of [0, 3, 50]) {
      const t = build({ dropped });
      t.down.rows = true;
      await t.run();
    }
    expect(waited).toEqual([10_000, 40_000, 60_000]);
  });
});

describe('one that was overtaken while it closed', () => {
  it('writes no reason and removes nothing', async () => {
    const t = build({ engine: { reconcileAfterRestore: failing('Broke') } });
    t.engine.reconcileAfterRestore = jest.fn(async () => {
      t.on.made = () => (t.job.turn = 'another');
      throw new Error('Broke');
    });
    expect(await t.run()).toBeUndefined();
    expect(t.job.errorMessage).toBeUndefined();
    expect(t.calls).toEqual([]);
  });

  it('asks again before each one it removes', async () => {
    const t = build();
    t.engine.reconcileAfterRestore = jest.fn(async () => {
      t.made.unshift({
        id: 'inst-9',
        applicationIds: [],
        status: 'RUNNING',
        restored: { job: 'rj-1' },
      });
      throw new Error('Broke');
    });
    const remove = t.installer.uninstall.getMockImplementation();
    t.installer.uninstall.mockImplementation(async (id: string) => {
      await remove(id);
      t.job.turn = 'another';
    });
    expect(await t.run()).toBeUndefined();
    expect(t.installer.uninstall).toHaveBeenCalledTimes(1);
  });
});

it('names the database of an earlier version also when its keys could not be taken back', async () => {
  const t = build({
    created: 'inst-0',
    standing: { status: 'RUNNING', displayName: 'shop-back' },
    access: { forget: failing('connect ECONNREFUSED') },
  });
  const said = await t.run();
  expect(said).toMatch(/"shop-back" is still there/);
  expect(said).toMatch(/may still hold the keys of the backup storage/);
  expect(t.job.errorMessage).toBe(said);
});

describe('a first try that could not be removed', () => {
  const left =
    /Flui first made another database named "shop-back" for this restore and could not remove it.*keys of the backup storage/;
  const twice = (more: World = {}) => {
    let first = true;
    const t = build({
      target: AT,
      ...more,
      engine: {
        endedBeforeTarget: jest.fn(async () => true),
        reconcileAfterRestore: jest.fn(async () => {
          if (!first) return;
          first = false;
          throw new Error('It went down');
        }),
      },
    });
    const install = t.installer.install.getMockImplementation();
    t.installer.install.mockImplementation(async (...args: any[]) => {
      const made = await install(...args);
      Object.assign(made.install, { displayName: 'shop-back' });
      return made;
    });
    return t;
  };

  it('is named, when the second one succeeds', async () => {
    const t = twice();
    t.installer.uninstall.mockImplementation(async () => {
      throw new Error('no answer');
    });
    expect(await t.run()).toBeUndefined();
    expect(t.job.status).toBe('completed');
    expect(t.job.previewResult.warning).toMatch(left);
    expect(t.job.previewResult.warning).toMatch(/nothing from the moment/);
    expect(t.job.previewResult.warning.match(/could not remove/g)).toHaveLength(
      1,
    );
  });

  it('is not named once it could be, in the end', async () => {
    const t = twice();
    const remove = t.installer.uninstall.getMockImplementation();
    t.installer.uninstall.mockImplementationOnce(async () => {
      throw new Error('no answer');
    });
    expect(await t.run()).toBeUndefined();
    expect(remove).toBeDefined();
    expect(t.made[0].status).toBe(CatalogInstallStatus.UNINSTALLING);
    expect(t.job.previewResult.warning).not.toMatch(/could not remove/);
  });

  it('is named also when it broke off halfway', async () => {
    const t = twice();
    t.installer.uninstall.mockImplementation(async (id: string) => {
      t.made.find((i) => i.id === id).status =
        CatalogInstallStatus.UNINSTALLING;
      throw new Error('no answer');
    });
    expect(await t.run()).toBeUndefined();
    expect(t.job.previewResult.warning).toMatch(left);
  });
});
