jest.mock('@kubernetes/client-node', () => ({}));

import { BackupStatusService } from './backup-status.service';

const NOW = new Date('2026-12-15T12:00:00Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const hoursAgo = (h: number) => minutesAgo(h * 60);

function build(input: {
  policyCreatedAt: Date;
  clusterCreatedAt: Date;
  artifacts?: Array<{ createdAt: Date }>;
  jobs?: unknown[];
}) {
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(input.jobs ?? []),
  };
  return new BackupStatusService(
    {
      find: jest
        .fn()
        .mockResolvedValue([
          { id: 'ctl', name: 'control', createdAt: input.clusterCreatedAt },
        ]),
    } as never,
    {
      find: jest.fn().mockResolvedValue([
        {
          id: 'auto',
          name: 'auto-daily',
          clusterId: 'ctl',
          enabled: true,
          status: 'active',
          createdAt: input.policyCreatedAt,
        },
      ]),
    } as never,
    { find: jest.fn().mockResolvedValue([]) } as never,
    { createQueryBuilder: jest.fn().mockReturnValue(qb) } as never,
    { find: jest.fn().mockResolvedValue(input.artifacts ?? []) } as never,
    null as never,
  );
}

describe('BackupStatusService — how recent the backups are', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(NOW));
  afterEach(() => jest.useRealTimers());

  it('reads a fresh installation with no backup yet as first backup pending', async () => {
    const status = await build({
      policyCreatedAt: minutesAgo(18),
      clusterCreatedAt: minutesAgo(20),
    }).getStatus('u1');

    const codes = status.alerts.map((a) => a.code);
    expect(codes).toContain('FIRST_BACKUP_PENDING');
    expect(codes).not.toContain('STALE_BACKUPS');
    expect(status.overall).toBe('info');
    expect(status.alerts.map((a) => a.message).join(' ')).not.toMatch(
      /36 hours/,
    );
  });

  it('starts the window with the cluster when a restored policy points at a new one', async () => {
    const status = await build({
      policyCreatedAt: hoursAgo(24 * 90),
      clusterCreatedAt: minutesAgo(20),
    }).getStatus('u1');

    expect(status.alerts.map((a) => a.code)).toContain('FIRST_BACKUP_PENDING');
  });

  it('calls backups stale once the window has passed without one', async () => {
    const status = await build({
      policyCreatedAt: hoursAgo(48),
      clusterCreatedAt: hoursAgo(50),
    }).getStatus('u1');

    expect(status.alerts.map((a) => a.code)).toContain('STALE_BACKUPS');
    expect(status.overall).toBe('warning');
  });

  it('says nothing about freshness when a backup completed inside the window', async () => {
    const status = await build({
      policyCreatedAt: hoursAgo(48),
      clusterCreatedAt: hoursAgo(50),
      artifacts: [{ createdAt: hoursAgo(3) }],
    }).getStatus('u1');

    expect(status.overall).toBe('ok');
    expect(status.alerts.map((a) => a.code)).toEqual(['ALL_GOOD']);
  });

  it('reports a volume awaiting a decision as that, not as a failed run', async () => {
    const status = await build({
      policyCreatedAt: minutesAgo(18),
      clusterCreatedAt: minutesAgo(20),
      jobs: [
        {
          id: 'j1',
          policyId: 'auto',
          status: 'failed',
          createdAt: minutesAgo(5),
          metadata: {
            volumesCopied: [],
            volumesNeedingDecision: [
              { volume: 'data', reason: 'being written to' },
            ],
            volumesFailed: [],
          },
        },
      ],
    }).getStatus('u1');

    expect(status.summary.failedJobsLast24h).toBe(0);
    expect(status.alerts.map((a) => a.code)).not.toContain('FAILED_JOBS_24H');
    expect(status.overall).not.toBe('critical');
  });
});
