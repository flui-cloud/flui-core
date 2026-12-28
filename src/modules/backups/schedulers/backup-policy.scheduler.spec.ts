// Pulled in transitively and ships ESM jest will not parse; unused on this path.
jest.mock('@kubernetes/client-node', () => ({}));

import { BackupPolicyScheduler } from './backup-policy.scheduler';

/**
 * A policy is born with `nextRunAt` null and `tick` only selects rows already
 * due, so nothing could ever make one due: every scheduled backup on the
 * installation waited forever while the policy read enabled and active. The
 * backfill that fixes it existed, said in its own docstring that it ran at
 * boot, and had no caller.
 */
describe('BackupPolicyScheduler, the first run a policy ever gets', () => {
  function make() {
    const scheduler = Object.create(
      BackupPolicyScheduler.prototype,
    ) as BackupPolicyScheduler;
    const r = scheduler as unknown as Record<string, unknown>;
    const found: unknown[] = [];
    const updated: { id: string; patch: Record<string, unknown> }[] = [];
    r.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    r.policyRepo = {
      find: jest.fn(async (q: unknown) => {
        found.push(q);
        return [{ id: 'p-1', cronSchedule: '0 2 * * *' }];
      }),
      update: jest.fn(async (id: string, patch: Record<string, unknown>) => {
        updated.push({ id, patch });
      }),
    };
    return { scheduler, found, updated };
  }

  it('is computed at boot, not left for a tick that cannot select it', async () => {
    const h = make();

    h.scheduler.onApplicationBootstrap();
    await new Promise((resolve) => setImmediate(resolve));

    expect(h.updated).toHaveLength(1);
    expect(h.updated[0].id).toBe('p-1');
    expect(h.updated[0].patch.nextRunAt).toBeInstanceOf(Date);
    expect((h.updated[0].patch.nextRunAt as Date).getTime()).toBeGreaterThan(
      Date.now(),
    );
  });

  it('looks only at policies that have a schedule and no next run', async () => {
    const h = make();

    await h.scheduler.backfillNextRun();

    const where = (h.found[0] as { where: Record<string, unknown> }).where;
    expect(where.enabled).toBe(true);
    expect(where.cronSchedule).toBeDefined();
    expect(where.nextRunAt).toBeDefined();
  });

  it('does not bring the application down when a cron cannot be parsed', async () => {
    const h = make();
    (h.scheduler as unknown as Record<string, unknown>).policyRepo = {
      find: jest.fn(async () => [{ id: 'p-1', cronSchedule: 'not a cron' }]),
      update: jest.fn(),
    };

    await expect(h.scheduler.backfillNextRun()).resolves.toBeUndefined();
  });
});

/**
 * The scheduler launched the daily policy of a cluster deleted weeks earlier:
 * every run failed against nothing and raised "needs attention" on the backup
 * overview.
 */
describe('BackupPolicyScheduler, a policy whose cluster is gone', () => {
  const PAST = new Date(Date.now() - 60_000);
  function make(cluster: Record<string, unknown> | null, claimable = true) {
    const scheduler = Object.create(
      BackupPolicyScheduler.prototype,
    ) as BackupPolicyScheduler;
    const r = scheduler as unknown as Record<string, unknown>;
    const policy = {
      id: 'p-1',
      clusterId: 'c-1',
      cronSchedule: '0 2 * * *',
      enabled: true,
      status: 'active',
      nextRunAt: PAST,
      metadata: { keep: 'me' },
    };
    const saved: Record<string, unknown>[] = [];
    const updated: { id: unknown; patch: Record<string, unknown> }[] = [];
    const jobs: unknown[] = [];
    r.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    r.policyRepo = {
      find: jest.fn(async () => [policy]),
      update: jest.fn(async (id: unknown, patch: Record<string, unknown>) => {
        updated.push({ id, patch });
        return { affected: claimable ? 1 : 0 };
      }),
      save: jest.fn(async (p: Record<string, unknown>) => {
        saved.push({ ...p });
      }),
    };
    r.clusterRepo = {
      find: jest.fn(async () => (cluster ? [{ id: 'c-1', ...cluster }] : [])),
    };
    r.jobsService = {
      createOnDemand: jest.fn(async (...args: unknown[]) => {
        jobs.push(args);
      }),
    };
    return { scheduler, saved, updated, jobs, policy, r };
  }

  it('pauses it with the reason instead of launching a job, when the cluster was deleted', async () => {
    const h = make({ status: 'deleted' });
    await h.scheduler.tick();

    expect(h.jobs).toHaveLength(0);
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0]).toMatchObject({
      enabled: false,
      status: 'paused',
      nextRunAt: null,
      metadata: { keep: 'me', pausedReason: 'cluster_gone' },
    });
  });

  it('pauses it when the cluster row is gone altogether', async () => {
    const h = make(null);
    await h.scheduler.tick();
    expect(h.jobs).toHaveLength(0);
    expect(h.saved[0]).toMatchObject({ status: 'paused' });
  });

  it('only skips the run for a lost cluster, which a rebuild may bring back', async () => {
    const h = make({ status: 'lost' });
    await h.scheduler.tick();

    expect(h.jobs).toHaveLength(0);
    expect(h.saved).toHaveLength(0);
    expect(h.updated[0].patch.nextRunAt).toBeInstanceOf(Date);
  });

  it('runs as before for a cluster that exists', async () => {
    const h = make({ status: 'ready' });
    await h.scheduler.tick();
    expect(h.jobs).toHaveLength(1);
    expect(h.saved).toHaveLength(0);
  });

  it('retires, at boot, the active policies of clusters deleted before this code ran', async () => {
    const h = make({ status: 'deleted', deletedAt: new Date() });
    await expect(h.scheduler.retireGoneClusterPolicies()).resolves.toBe(1);
    expect(h.saved[0]).toMatchObject({ status: 'paused' });
  });

  it('claims the run before queueing it, moving it forward only while it is still due', async () => {
    const h = make({ status: 'ready' });
    await h.scheduler.tick();
    expect(h.updated).toHaveLength(1);
    const [{ id, patch }] = h.updated;
    expect(id).toMatchObject({ id: 'p-1', nextRunAt: expect.anything() });
    expect(patch.lastRunAt).toBeInstanceOf(Date);
    expect((patch.nextRunAt as Date).getTime()).toBeGreaterThan(Date.now());
    expect(h.jobs).toHaveLength(1);
  });

  it('does not queue a run another copy of the API already claimed', async () => {
    const h = make({ status: 'ready' }, false);
    await h.scheduler.tick();
    expect(h.updated).toHaveLength(1);
    expect(h.jobs).toHaveLength(0);
  });

  it('gives the claim back when the run cannot be queued, so the next tick tries again', async () => {
    const h = make({ status: 'ready' });
    (h.r.jobsService as { createOnDemand: jest.Mock }).createOnDemand = jest.fn(
      async () => {
        throw new Error('redis down');
      },
    );
    await h.scheduler.tick();
    expect(h.updated).toHaveLength(2);
    const claimedNext = h.updated[0].patch.nextRunAt;
    expect(h.updated[1].id).toEqual({ id: 'p-1', nextRunAt: claimedNext });
    expect(h.updated[1].patch).toEqual({ lastRunAt: null, nextRunAt: PAST });
  });
});

/**
 * The continuous policy of a database deleted before deleting paused its
 * policies kept running every night for weeks, each run failing with "This
 * database is not running... Start it and try again".
 */
describe('BackupPolicyScheduler, a policy whose application is gone', () => {
  const PAST = new Date(Date.now() - 60_000);
  const DELETED_AT = new Date('2026-09-26T21:23:59Z');
  function make(apps: Record<string, unknown>[], applicationIds = ['a-1']) {
    const scheduler = Object.create(
      BackupPolicyScheduler.prototype,
    ) as BackupPolicyScheduler;
    const r = scheduler as unknown as Record<string, unknown>;
    const policy = {
      id: 'p-1',
      clusterId: 'c-1',
      cronSchedule: '30 2 * * *',
      enabled: true,
      status: 'active',
      nextRunAt: PAST,
      scopeSelector: { applicationIds },
      metadata: { generation: 'g1' },
    };
    const saved: Record<string, unknown>[] = [];
    const jobs: unknown[] = [];
    r.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    r.policyRepo = {
      find: jest.fn(async () => [policy]),
      update: jest.fn(async () => ({ affected: 1 })),
      save: jest.fn(async (p: Record<string, unknown>) => {
        saved.push({ ...p });
      }),
    };
    r.clusterRepo = {
      find: jest.fn(async () => [{ id: 'c-1', status: 'ready' }]),
    };
    r.appRepo = { find: jest.fn(async () => apps) };
    r.jobsService = {
      createOnDemand: jest.fn(async (...args: unknown[]) => {
        jobs.push(args);
      }),
    };
    const policyStopped = jest.fn(async () => undefined);
    r.alerts = { policyStopped };
    return { scheduler, saved, jobs, policyStopped };
  }

  it('pauses it with the deleted application recorded instead of launching a job', async () => {
    const h = make([
      { id: 'a-1', name: 'pg-bgs', status: 'deleted', deletedAt: DELETED_AT },
    ]);
    await h.scheduler.tick();

    expect(h.jobs).toHaveLength(0);
    expect(h.policyStopped).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p-1' }),
      'stopped: its application was deleted',
    );
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0]).toMatchObject({
      enabled: false,
      status: 'paused',
      metadata: {
        generation: 'g1',
        sourceDeleted: {
          at: DELETED_AT.toISOString(),
          applicationId: 'a-1',
          applicationName: 'pg-bgs',
        },
      },
    });
  });

  it('pauses it when the application row is gone altogether', async () => {
    const h = make([]);
    await h.scheduler.tick();
    expect(h.jobs).toHaveLength(0);
    expect(h.saved[0]).toMatchObject({
      status: 'paused',
      metadata: { sourceDeleted: { applicationId: 'a-1' } },
    });
  });

  it('runs while the application is only being deleted, since that can fail', async () => {
    const h = make([{ id: 'a-1', name: 'pg-bgs', status: 'deleting' }]);
    await h.scheduler.tick();
    expect(h.jobs).toHaveLength(1);
    expect(h.saved).toHaveLength(0);
  });

  it('runs while one of the applications it protects is still there', async () => {
    const h = make(
      [
        { id: 'a-1', name: 'web', status: 'deleted', deletedAt: DELETED_AT },
        { id: 'a-2', name: 'worker', status: 'running' },
      ],
      ['a-1', 'a-2'],
    );
    await h.scheduler.tick();
    expect(h.jobs).toHaveLength(1);
    expect(h.saved).toHaveLength(0);
  });

  it('pauses, at boot, the active policies of applications deleted before this code ran', async () => {
    const h = make([
      { id: 'a-1', name: 'pg-bgs', status: 'deleted', deletedAt: DELETED_AT },
    ]);
    await expect(h.scheduler.closeDeletedSourcePolicies()).resolves.toBe(1);
    expect(h.saved[0]).toMatchObject({ enabled: false, status: 'paused' });
  });
});

/**
 * After a platform restore the API paused the platform policy at its first
 * start, because it still named the old control cluster the restore had
 * retired: the restored installation backed itself up no more.
 */
describe('BackupPolicyScheduler, the platform policy after a platform restore', () => {
  function make(policy: Record<string, unknown>, live: { id: string } | null) {
    const scheduler = Object.create(
      BackupPolicyScheduler.prototype,
    ) as BackupPolicyScheduler;
    const r = scheduler as unknown as Record<string, unknown>;
    const updated: { where: unknown; patch: Record<string, unknown> }[] = [];
    r.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    r.policyRepo = {
      find: jest.fn(async () => [policy]),
      update: jest.fn(
        async (where: unknown, patch: Record<string, unknown>) => {
          updated.push({ where, patch });
        },
      ),
    };
    r.clusterRepo = {
      findOne: jest.fn(async () => live),
      find: jest.fn(async () => [
        { id: 'old-control', status: 'deleted', deletedAt: new Date() },
      ]),
    };
    return { scheduler, updated };
  }

  const platformPolicy = (metadata: Record<string, unknown>) => ({
    id: 'platform-1',
    clusterId: 'old-control',
    engineClass: 'platform',
    cronSchedule: '0 2 * * *',
    enabled: false,
    status: 'paused',
    metadata,
  });

  it('moves it to the live control cluster and lifts the pause the loss caused', async () => {
    const h = make(platformPolicy({ pausedReason: 'cluster_gone' }), {
      id: 'new-control',
    });

    await expect(h.scheduler.adoptPlatformPolicies()).resolves.toBe(1);

    expect(h.updated).toHaveLength(1);
    expect(h.updated[0].patch).toMatchObject({
      clusterId: 'new-control',
      enabled: true,
      status: 'active',
      metadata: {},
    });
    expect(h.updated[0].patch.nextRunAt).toBeInstanceOf(Date);
  });

  it('moves it but keeps a pause a person chose', async () => {
    const h = make(platformPolicy({ pausedReason: 'by_hand' }), {
      id: 'new-control',
    });

    await h.scheduler.adoptPlatformPolicies();

    expect(h.updated[0].patch).toEqual({ clusterId: 'new-control' });
  });

  it('waits while the new control cluster has no row yet', async () => {
    const h = make(platformPolicy({ pausedReason: 'cluster_gone' }), null);

    await expect(h.scheduler.adoptPlatformPolicies()).resolves.toBe(0);
    expect(h.updated).toHaveLength(0);
  });
});
