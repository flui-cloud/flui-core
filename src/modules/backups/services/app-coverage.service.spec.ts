import { IsNull } from 'typeorm';
import { AppCoverageService } from './app-coverage.service';
import { BackupScope } from '../enums/backup-scope.enum';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { BackupPolicyStatus } from '../enums/backup-policy-status.enum';
import { BackupJobStatus } from '../enums/backup-job.enum';

const NOW = new Date('2026-09-27T12:00:00Z');

const app = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: id,
  slug: id,
  kind: 'APPLICATION',
  category: 'user',
  clusterId: 'c1',
  k8sNamespace: `ns-${id}`,
  volumes: [],
  workloadKind: 'Deployment',
  ...over,
});

const policy = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: id,
  clusterId: 'c1',
  scope: BackupScope.APPLICATIONS,
  engineClass: BackupEngineClass.VOLUME_COPY,
  scopeSelector: {},
  cronSchedule: '0 3 * * *',
  enabled: true,
  status: BackupPolicyStatus.ACTIVE,
  createdAt: new Date('2026-09-01T00:00:00Z'),
  ...over,
});

function build(opts: {
  policies: unknown[];
  jobs: Array<{
    policyId: string;
    applicationId: string | null;
    at: string;
    needsDecision?: Array<{ volume: string; reason: string }>;
    failed?: Array<{ volume: string; reason: string }>;
  }>;
  liveClusters?: string[];
  apps?: unknown[];
  protections?: unknown[];
}) {
  const qb: Record<string, jest.Mock> = {};
  for (const m of [
    'select',
    'addSelect',
    'where',
    'andWhere',
    'leftJoin',
    'orderBy',
    'limit',
  ]) {
    qb[m] = jest.fn(() => qb);
  }
  qb.getRawMany = jest.fn(async () =>
    [...opts.jobs].sort((a, b) => b.at.localeCompare(a.at)),
  );
  const apps = {
    find: jest.fn(async () => opts.apps ?? []),
    findOne: jest.fn(),
  };
  const clusters = {
    find: jest.fn(async (q: { where: { id?: unknown } }) =>
      q.where.id
        ? [{ id: 'c1', name: 'wc-1' }]
        : (opts.liveClusters ?? ['c1']).map((id) => ({ id })),
    ),
  };
  const policies = { find: jest.fn(async () => opts.policies) };
  const jobs = { createQueryBuilder: jest.fn(() => qb) };
  return {
    qb,
    apps,
    service: new AppCoverageService(
      apps as never,
      clusters as never,
      policies as never,
      jobs as never,
      { find: jest.fn(async () => opts.protections ?? []) } as never,
    ),
  };
}

describe('AppCoverageService', () => {
  it('counts finished runs, and a run naming one app only for that app', async () => {
    const { service, qb } = build({
      policies: [
        policy('cluster', { scopeSelector: { applicationIds: ['web'] } }),
        policy('db', {
          engineClass: BackupEngineClass.DATABASE,
          scopeSelector: { applicationIds: ['pg'] },
          retentionDays: 14,
          nextRunAt: new Date('2026-09-28T03:00:00Z'),
        }),
      ],
      jobs: [
        { policyId: 'db', applicationId: 'pg', at: '2026-09-27T03:02:00Z' },
        {
          policyId: 'cluster',
          applicationId: null,
          at: '2026-09-10T03:02:00Z',
        },
      ],
    });

    const result = await service.forApplications(
      [
        app('pg', { kind: 'DATABASE' }),
        app('web', { volumes: [{ name: 'd', mountPath: '/d' }] }),
        app('static'),
      ] as never,
      NOW,
    );

    expect(qb.andWhere).toHaveBeenCalledWith('j.status IN (:...statuses)', {
      statuses: [
        BackupJobStatus.COMPLETED,
        BackupJobStatus.PARTIALLY_COMPLETED,
      ],
    });
    const byId = Object.fromEntries(
      result.applications.map((r) => [r.applicationId, r]),
    );
    expect(byId.pg).toMatchObject({
      coverage: 'protected',
      alarm: false,
      clusterName: 'wc-1',
      policy: {
        id: 'db',
        engineClass: 'database',
        schedule: '0 3 * * *',
        retentionDays: 14,
        nextRunAt: '2026-09-28T03:00:00.000Z',
      },
      lastSuccessAt: '2026-09-27T03:02:00.000Z',
      protectedUntil: '2026-09-29T03:00:00.000Z',
      protectPath: null,
    });
    expect(byId.web).toMatchObject({
      coverage: 'unprotected',
      reason: 'stale',
      alarm: true,
      lastSuccessAt: '2026-09-10T03:02:00.000Z',
      protectedUntil: null,
      protectPath:
        '/management/backup/policies/new?clusterId=c1&applicationId=web&engineClass=volume_copy',
    });
    expect(byId.static.protectPath).toBeNull();
    expect(byId.static).toMatchObject({ holdsData: false, alarm: false });
    expect(result.applications[0].applicationId).toBe('web');
    expect(result.summary).toEqual({
      applications: 3,
      holdingData: 2,
      protected: 1,
      pending: 0,
      toVerify: 0,
      unprotected: 2,
      notBackedUpByChoice: 0,
      alarms: 1,
    });
  });

  it('asks nothing of the job history when no policy exists', async () => {
    const { service, qb } = build({ policies: [], jobs: [] });
    const result = await service.forApplications([app('a')] as never, NOW);
    expect(qb.getRawMany).not.toHaveBeenCalled();
    expect(result.applications[0]).toMatchObject({ reason: 'no_policy' });
  });

  it('leaves out applications on clusters that are gone', async () => {
    const { service, apps } = build({
      policies: [],
      jobs: [],
      liveClusters: [],
    });
    expect(await service.candidates()).toEqual([]);
    expect(await service.candidates('c1')).toEqual([]);
    expect(apps.find).not.toHaveBeenCalled();
  });

  it('does not call an application protected by a copy that left a volume out', async () => {
    const { service } = build({
      policies: [
        policy('copy-web', { scopeSelector: { applicationIds: ['web'] } }),
        policy('copy-cms', { scopeSelector: { applicationIds: ['cms'] } }),
      ],
      jobs: [
        {
          policyId: 'copy-web',
          applicationId: null,
          at: '2026-09-27T03:32:00Z',
          needsDecision: [
            { volume: 'data-web-0', reason: 'an unrecognised database' },
          ],
        },
        {
          policyId: 'copy-cms',
          applicationId: null,
          at: '2026-09-27T03:31:00Z',
          needsDecision: [],
          failed: [],
        },
      ],
    });
    const result = await service.forApplications(
      [
        app('web', { volumes: [{ name: 'data', mountPath: '/data' }] }),
        app('cms', { volumes: [{ name: 'd', mountPath: '/d' }] }),
      ] as never,
      NOW,
    );
    const byId = Object.fromEntries(
      result.applications.map((r) => [r.applicationId, r]),
    );
    expect(byId.web).toMatchObject({
      coverage: 'unprotected',
      reason: 'left_out',
      alarm: true,
    });
    expect(byId.cms).toMatchObject({ coverage: 'protected', alarm: false });
  });

  it('never counts a policy of the retired cluster-wide engine', async () => {
    const { service, qb } = build({
      policies: [
        policy('old', {
          engineClass: 'volume',
          scope: BackupScope.CLUSTER_ALL,
          enabled: false,
          status: BackupPolicyStatus.PAUSED,
        }),
      ],
      jobs: [
        { policyId: 'old', applicationId: null, at: '2026-09-27T03:02:00Z' },
      ],
    });
    const result = await service.forApplications(
      [app('web', { volumes: [{ name: 'd', mountPath: '/d' }] })] as never,
      NOW,
    );
    expect(qb.getRawMany).toHaveBeenCalled();
    expect(result.applications[0]).toMatchObject({
      coverage: 'unprotected',
      reason: 'no_policy',
      alarm: true,
    });
  });

  it('says why protecting the cluster has not covered a database, and offers no policy while it is not running', async () => {
    const { service } = build({
      policies: [],
      jobs: [],
      protections: [
        {
          clusterId: 'c1',
          applications: {
            pg: {
              outcome: 'waiting',
              reason: 'the database is not running yet',
              at: '2026-09-27T11:00:00Z',
            },
          },
        },
      ],
    });
    const result = await service.forApplications(
      [app('pg', { kind: 'DATABASE', status: 'stopped' })] as never,
      NOW,
    );
    expect(result.applications[0]).toMatchObject({
      coverage: 'unprotected',
      alarm: true,
      protectPath: null,
      applicationPath: '/apps/applications/pg',
      pending: {
        outcome: 'waiting',
        reason: 'the database is not running yet',
        protectHelps: false,
      },
    });
  });

  it('lists an app a person decided not to back up apart, with the decision and no gap to fill', async () => {
    const decision = {
      notBackedUp: true,
      note: 'scratch copy',
      decidedBy: 'u1',
      decidedByName: 'Dawit',
      decidedAt: '2026-09-27T10:00:00.000Z',
    };
    const { service } = build({
      policies: [policy('db', { scopeSelector: { applicationIds: ['pg'] } })],
      jobs: [],
      protections: [
        {
          clusterId: 'c1',
          applications: {
            pg: {
              outcome: 'waiting',
              reason: 'the database is not running yet',
              at: '2026-09-27T11:00:00Z',
            },
          },
        },
      ],
    });
    const result = await service.forApplications(
      [
        app('pg', {
          kind: 'DATABASE',
          status: 'stopped',
          backupDecision: decision,
        }),
      ] as never,
      NOW,
    );
    expect(result.applications[0]).toMatchObject({
      coverage: 'not_backed_up_by_choice',
      reason: 'not_backed_up_by_choice',
      alarm: false,
      protectPath: null,
      pending: null,
      decision,
      policy: { id: 'db' },
    });
    expect(result.summary).toMatchObject({
      unprotected: 0,
      notBackedUpByChoice: 1,
      alarms: 0,
    });
  });
});

it('asks for no backup of what was made for a temporary instance', async () => {
  const { service, apps } = build({ policies: [], jobs: [] });
  await service.candidates();
  expect(apps.find).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ stackInstanceId: IsNull() }),
    }),
  );
});
