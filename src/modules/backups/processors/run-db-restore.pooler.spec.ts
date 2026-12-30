jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { RunDbRestoreProcessor } from './run-db-restore.processor';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';

const SOURCE = 'eef3d3f8-0000-4000-8000-000000000001';

function run(
  sourceApp: unknown,
  engineOver: Record<string, unknown> = {},
  target: Record<string, string> = {},
  again: { status?: string; standing?: unknown; loadFails?: boolean } = {},
) {
  const calls: string[] = [];
  const artifact = {
    id: 'art-1',
    engine: 'postgres',
    engineClass: 'database',
    engineRef: '20260926-211800F',
    createdAt: new Date('2026-09-26T21:18:07Z'),
    manifestSummary: { applicationId: SOURCE },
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
    reconcileAfterRestore: jest.fn(async () => {
      calls.push('primary');
    }),
    ...engineOver,
  };
  const access = {
    forget: jest.fn(async (prefix: string) => {
      if (prefix === 'FLUI_PG_') calls.push('forget');
    }),
    restart: jest.fn(async () => {
      calls.push('restart');
      return null;
    }),
  };
  const install = {
    id: 'inst-1',
    status: CatalogInstallStatus.RUNNING,
    applicationIds: ['new-app'],
  };
  const installer = {
    install: jest.fn().mockResolvedValue({ install }),
    uninstall: jest.fn(async () => {
      calls.push('uninstall');
    }),
  };
  const installs = {
    findOne: jest.fn().mockResolvedValue(install),
    find: jest.fn(async () =>
      again.standing
        ? [again.standing]
        : installer.install.mock.calls.length
          ? [install]
          : [],
    ),
    update: jest.fn(),
  };
  const apps = {
    findOne: jest.fn().mockResolvedValue(sourceApp),
    save: jest.fn(),
  };
  const poolers = {
    bringUp: jest.fn(async () => {
      calls.push('pooler');
      return { routed: true, reason: null };
    }),
  };
  const placement = { mayUseMaster: jest.fn().mockResolvedValue(true) };
  const processor = new RunDbRestoreProcessor(
    { update: jest.fn() } as never,
    apps as never,
    installs as never,
    { findOne: jest.fn().mockResolvedValue(null) } as never,
    {
      findById: jest.fn().mockResolvedValue({
        id: 'rj-1',
        status: again.status,
        artifactId: 'art-1',
        userId: 'u1',
        sourceDestinationId: 'dest-1',
        recoveryTargetTime: null,
        targetSelector: {
          newInstall: { name: 'pg-restored', clusterId: 'c1', ...target },
        },
      }),
      update: jest.fn(),
    } as never,
    {
      findArtifact: jest.fn().mockResolvedValue(artifact),
      findLatestDbArtifactForApp: jest.fn().mockResolvedValue(artifact),
    } as never,
    { findById: jest.fn().mockResolvedValue({ id: 'dest-1' }) } as never,
    { forEngine: jest.fn().mockReturnValue(engine) } as never,
    {
      findPublishedBySlug: jest.fn().mockResolvedValue({
        manifest: {
          spec: {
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
    poolers as never,
    access as never,
    undefined,
    placement as never,
  );
  const done = processor.handle({
    data: { restoreJobId: 'rj-1', operationId: 'op-1' },
  } as never);
  const options = () =>
    (
      installer.install.mock.calls[0] as unknown as [
        string,
        { options?: unknown },
      ]
    )[1].options;
  return {
    processor,
    done,
    options,
    poolers,
    calls,
    installer,
    access,
    apps,
    placement,
  };
}

describe('a restored PostgreSQL and the pooler', () => {
  it('gets the pooler its source had, in the same mode', async () => {
    const r = run({
      id: SOURCE,
      env: [],
      pooler: { enabled: true, mode: 'session' },
    });
    await r.done;
    expect(r.options()).toEqual({ pooler: true, poolerSessionMode: true });
  });

  it('gets none when its source had none', async () => {
    const r = run({ id: SOURCE, env: [], pooler: null });
    await r.done;
    expect(r.options()).toEqual({ pooler: false, poolerSessionMode: false });
  });

  it('gets none when the source is gone', async () => {
    const r = run(null);
    await r.done;
    expect(r.options()).toEqual({ pooler: false, poolerSessionMode: false });
  });

  it('states no pooler options for an engine whose catalog app has none', async () => {
    const r = run(
      { id: SOURCE, env: [], pooler: { enabled: true, mode: 'session' } },
      { engine: 'mariadb', catalogSlug: 'mariadb' },
    );
    await r.done.catch(() => undefined);
    expect(r.options()).toBeUndefined();
  });

  it('sets the pooler role up once the restored database is a primary', async () => {
    const r = run({
      id: SOURCE,
      env: [],
      pooler: { enabled: true, mode: 'transaction' },
    });
    await r.done;
    expect(r.poolers.bringUp).toHaveBeenCalledWith('new-app');
    expect(r.calls[0]).toBe('primary');
    expect(r.calls.at(-1)).toBe('pooler');
  });
});

it('installs a restored database in the project the restore names', async () => {
  const r = run({ id: SOURCE, env: [] }, {}, { projectId: 'p-shop' });
  await r.done;
  expect(r.installer.install.mock.calls[0]).toContainEqual(
    expect.objectContaining({ projectId: 'p-shop' }),
  );
});

it('lets a restored database run on the main server when it may', async () => {
  const r = run({ id: SOURCE, env: [] });
  await r.done;
  expect(r.placement.mayUseMaster).toHaveBeenCalledWith('c1', 'u1');
  expect(r.installer.install.mock.calls[0]).toContainEqual(
    expect.objectContaining({ allowMasterPlacement: true }),
  );
});

describe('the keys a restored database read its backup with', () => {
  it('are taken back before anything else uses it, and its row is never written whole', async () => {
    const r = run(null);
    await r.done;
    expect(r.calls).toEqual(['primary', 'forget', 'restart', 'pooler']);
    expect(r.access.forget).toHaveBeenCalledWith('FLUI_PG_', 'inst-1', [
      'new-app',
    ]);
    expect(r.apps.save).not.toHaveBeenCalled();
  });

  it('are taken back also when the restore fails', async () => {
    const r = run(null, {
      reconcileAfterRestore: undefined,
      loadIntoRestored: jest.fn().mockRejectedValue(new Error('It is damaged')),
    });
    await expect(r.done).rejects.toThrow(/damaged.*is being removed/s);
    expect(r.calls).toEqual(['forget', 'uninstall']);
  });
});

describe('a restore handed over after Flui was stopped', () => {
  it('goes on with the database it had already made', async () => {
    const standing = { id: 'inst-1', status: 'installing' };
    const r = run(null, {}, {}, { status: 'restoring', standing });
    await r.done;
    expect(r.installer.install).not.toHaveBeenCalled();
    expect(r.calls).toContain('pooler');
  });

  it('makes one when it had not got that far', async () => {
    const r = run(null, {}, {}, { status: 'restoring' });
    await r.done;
    expect(r.installer.install).toHaveBeenCalledTimes(1);
  });

  it.each(['completed', 'failed'])(
    'does nothing when it was %s',
    async (status) => {
      const r = run(null, {}, {}, { status });
      await r.done;
      expect(r.installer.install).not.toHaveBeenCalled();
      expect(r.calls).toEqual([]);
    },
  );

  it.each<[string, string, number, number]>([
    ['is picked up again when the queue dropped it', 'restoring', 0, 1],
    ['is left alone once it is over', 'completed', 0, 0],
    ['is picked up to be closed when it was dropped often', 'restoring', 5, 1],
  ])('%s', async (_what, status, timesDropped, retries) => {
    const r = run(null, {}, {}, { status });
    await r.done;
    const job = {
      data: { restoreJobId: 'rj-1', operationId: 'op-1', timesDropped },
      update: jest.fn(),
      retry: jest.fn(),
    };
    await r.processor.takenUpAgain(job as never);
    expect(job.retry).toHaveBeenCalledTimes(retries);
  });
});
