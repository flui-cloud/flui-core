jest.mock('@kubernetes/client-node', () => ({}));

import { BackupAlertService, isMissed } from './backup-alert.service';
import { BackupJobStatus } from '../enums/backup-job.enum';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { AlertEventsService } from '../../observability/services/alert-events.service';
import { AlertRoutingService } from '../../observability/services/alert-routing.service';

function harness(
  engineClass: BackupEngineClass,
  metadata: Record<string, unknown> = {},
) {
  const stopped = { now: false };
  const events: Array<{ fingerprint: string; status: string; startsAt: Date }> =
    [];
  const record = jest.fn(async (alerts: Array<Record<string, any>>) => {
    const a = alerts[0];
    const existing = events.find(
      (e) => e.fingerprint === a.fingerprint && e.startsAt === a.startsAt,
    );
    if (!existing) {
      events.push({
        fingerprint: a.fingerprint,
        status: a.status,
        startsAt: a.startsAt,
      });
      return a.status === 'firing' ? [{ kind: 'fired', event: a }] : [];
    }
    const was = existing.status;
    existing.status = a.status;
    return was === 'firing' && a.status === 'resolved'
      ? [{ kind: 'resolved', event: a }]
      : [];
  });
  const deliver = jest.fn().mockResolvedValue(undefined);
  const svc = new BackupAlertService(
    {
      findOne: async () => ({
        id: 'j1',
        policyId: 'p1',
        errorMessage: 'bucket unreachable',
        metadata,
      }),
    } as never,
    {
      findOne: async () => ({
        id: 'p1',
        name: 'nightly',
        engineClass,
        clusterId: 'c1',
        userId: 'owner-1',
        enabled: !stopped.now,
      }),
    } as never,
    {
      findOne: async (q: { where: { fingerprint: string } }) =>
        events.find(
          (e) => e.status === 'firing' && e.fingerprint === q.where.fingerprint,
        ) ?? null,
    } as never,
    {
      get: (token: unknown) =>
        token === AlertEventsService
          ? { record }
          : token === AlertRoutingService
            ? { deliver }
            : undefined,
    } as never,
  );
  return { svc, record, deliver, events, stopped };
}

describe('BackupAlertService', () => {
  it('raises the alert on the first failure only, and closes it on the next success', async () => {
    const h = harness(BackupEngineClass.VOLUME_COPY);
    await h.svc.settled('j1', BackupJobStatus.FAILED);
    await h.svc.settled('j1', BackupJobStatus.FAILED);
    await h.svc.settled('j1', BackupJobStatus.COMPLETED);
    expect(h.deliver.mock.calls.map((c) => c[0])).toEqual([
      'fired',
      'resolved',
    ]);
    expect(h.deliver.mock.calls[0][1]).toMatchObject({
      alertname: 'FluiBackupFailed',
      severity: 'warning',
    });
    expect(h.deliver.mock.calls[0][2]).toEqual({ ownerUserId: 'owner-1' });
    expect(h.deliver.mock.calls[0][1].annotations.summary).toContain(
      'bucket unreachable',
    );
  });

  it('records nothing for a success with no failure open', async () => {
    const h = harness(BackupEngineClass.VOLUME_COPY);
    await h.svc.settled('j1', BackupJobStatus.COMPLETED);
    expect(h.record).not.toHaveBeenCalled();
    expect(h.deliver).not.toHaveBeenCalled();
  });

  it('treats a failed platform backup as critical and tells the administrators', async () => {
    const h = harness(BackupEngineClass.PLATFORM);
    await h.svc.settled('j1', BackupJobStatus.FAILED);
    expect(h.deliver.mock.calls[0][1].severity).toBe('critical');
    expect(h.deliver.mock.calls[0][2]).toEqual({ ownerUserId: null });
  });

  it('neither opens nor closes an episode on a partial run', async () => {
    const h = harness(BackupEngineClass.VOLUME_COPY);
    await h.svc.settled('j1', BackupJobStatus.PARTIALLY_COMPLETED);
    expect(h.record).not.toHaveBeenCalled();

    await h.svc.settled('j1', BackupJobStatus.FAILED);
    await h.svc.settled('j1', BackupJobStatus.PARTIALLY_COMPLETED);
    expect(h.deliver.mock.calls.map((c) => c[0])).toEqual(['fired']);
    expect(h.events.filter((e) => e.status === 'firing')).toHaveLength(1);

    await h.svc.settled('j1', BackupJobStatus.COMPLETED);
    expect(h.deliver.mock.calls.map((c) => c[0])).toEqual([
      'fired',
      'resolved',
    ]);
  });

  it('tells the owner once that changes after the copy are not being saved', async () => {
    const h = harness(BackupEngineClass.DATABASE, { changesNotSaved: true });
    await h.svc.settled('j1', BackupJobStatus.PARTIALLY_COMPLETED);
    await h.svc.settled('j1', BackupJobStatus.PARTIALLY_COMPLETED);
    await h.svc.settled('j1', BackupJobStatus.COMPLETED);
    expect(h.deliver.mock.calls.map((c) => c[0])).toEqual([
      'fired',
      'resolved',
    ]);
  });

  it('closes what was open for a policy that is deleted, and is silent otherwise', async () => {
    const h = harness(BackupEngineClass.DATABASE);
    const policy = {
      id: 'p1',
      name: 'nightly',
      engineClass: BackupEngineClass.DATABASE,
      userId: 'owner-1',
      cronSchedule: '0 3 * * *',
      nextRunAt: new Date('2026-01-01T03:00:00Z'),
    } as never;
    await h.svc.policyDeleted(policy);
    expect(h.record).not.toHaveBeenCalled();

    await h.svc.settled('j1', BackupJobStatus.FAILED);
    h.events.push({
      fingerprint: 'backup-missed:p1',
      status: 'firing',
      startsAt: new Date('2026-01-02T03:00:00Z'),
    });
    await h.svc.policyDeleted(policy);
    expect(h.events.map((e) => [e.fingerprint, e.status])).toEqual([
      ['backup:p1', 'resolved'],
      ['backup-missed:p1', 'resolved'],
    ]);
    expect(h.deliver.mock.calls.at(-1)?.[1].annotations.summary).toContain(
      'deleted',
    );
    expect(h.deliver.mock.calls.at(-1)?.[2]).toEqual({
      ownerUserId: 'owner-1',
    });
  });

  it('opens one episode when two runs of the same policy fail together', async () => {
    const h = harness(BackupEngineClass.VOLUME_COPY);
    await Promise.all([
      h.svc.settled('j1', BackupJobStatus.FAILED),
      h.svc.settled('j2', BackupJobStatus.FAILED),
    ]);
    expect(h.events).toHaveLength(1);
    expect(h.deliver.mock.calls.map((c) => c[0])).toEqual(['fired']);
  });

  it('ignores states that are not an outcome', async () => {
    const h = harness(BackupEngineClass.VOLUME_COPY);
    await h.svc.settled('j1', BackupJobStatus.RUNNING);
    expect(h.record).not.toHaveBeenCalled();
  });
});

describe('a scheduled backup that never started', () => {
  const now = new Date('2026-12-02T10:00:00Z');
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

  it('is missed once its run is overdue by more than the grace', () => {
    expect(
      isMissed(
        { cronSchedule: '0 2 * * *', nextRunAt: hoursAgo(3) },
        now,
        2 * 3_600_000,
      ),
    ).toBe(true);
    expect(
      isMissed(
        { cronSchedule: '0 2 * * *', nextRunAt: hoursAgo(1) },
        now,
        2 * 3_600_000,
      ),
    ).toBe(false);
    expect(
      isMissed(
        { cronSchedule: undefined, nextRunAt: hoursAgo(30) },
        now,
        2 * 3_600_000,
      ),
    ).toBe(false);
  });

  function missedHarness(nextRunAt: Date) {
    const events: Array<{
      fingerprint: string;
      status: string;
      startsAt: Date;
    }> = [];
    const record = jest.fn(async (alerts: Array<Record<string, any>>) => {
      const a = alerts[0];
      const open = events.find(
        (e) => e.fingerprint === a.fingerprint && e.status === 'firing',
      );
      if (a.status === 'firing' && !open) {
        events.push({
          fingerprint: a.fingerprint,
          status: 'firing',
          startsAt: a.startsAt,
        });
        return [{ kind: 'fired', event: a }];
      }
      if (a.status === 'resolved' && open) {
        open.status = 'resolved';
        return [{ kind: 'resolved', event: a }];
      }
      return [];
    });
    const deliver = jest.fn().mockResolvedValue(undefined);
    const policy = {
      id: 'p1',
      name: 'nightly',
      engineClass: BackupEngineClass.DATABASE,
      clusterId: 'c1',
      userId: 'owner-1',
      cronSchedule: '0 2 * * *',
      nextRunAt,
    };
    const svc = new BackupAlertService(
      {} as never,
      { find: async () => [policy] } as never,
      {
        findOne: async () => events.find((e) => e.status === 'firing') ?? null,
      } as never,
      {
        get: (token: unknown) =>
          token === AlertEventsService
            ? { record }
            : token === AlertRoutingService
              ? { deliver }
              : undefined,
      } as never,
    );
    return { svc, deliver, policy };
  }

  it('opens one episode, tells the owner, and closes it when the schedule moves on', async () => {
    const { svc, deliver, policy } = missedHarness(hoursAgo(5));
    await svc.checkMissed(now);
    await svc.checkMissed(now);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][1]).toMatchObject({
      alertname: 'FluiBackupMissed',
      fingerprint: 'backup-missed:p1',
    });
    expect(deliver.mock.calls[0][2]).toEqual({ ownerUserId: 'owner-1' });
    policy.nextRunAt = new Date(now.getTime() + 3_600_000);
    await svc.checkMissed(now);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[1][0]).toBe('resolved');
  });
});

describe('platform readiness', () => {
  const noKey = {
    id: 'recipient' as const,
    ok: false,
    says: 'No platform key is set',
    fix: 'flui backup platform init',
  };
  const stale = {
    id: 'fresh-backup' as const,
    ok: false,
    says: 'Something was added after the last good backup',
    fix: 'flui backup job run --policy p1',
  };

  it('opens one critical episode for the administrators while the backup cannot run, and closes it when it can', async () => {
    const h = harness(BackupEngineClass.PLATFORM);
    await h.svc.settleReadiness([noKey]);
    await h.svc.settleReadiness([noKey]);
    await h.svc.settleReadiness([]);
    expect(h.deliver.mock.calls.map((c) => c[0])).toEqual([
      'fired',
      'resolved',
    ]);
    expect(h.deliver.mock.calls[0][1]).toMatchObject({
      alertname: 'FluiPlatformNotRecoverable',
      severity: 'critical',
      fingerprint: 'platform-readiness',
    });
    expect(h.deliver.mock.calls[0][1].annotations).toEqual({
      summary:
        'Flui could not be rebuilt from its backup: No platform key is set',
      description: 'flui backup platform init',
    });
    expect(h.deliver.mock.calls[1][1].annotations.summary).toBe(
      'The platform backup can run again',
    );
    expect(h.deliver.mock.calls[0][2]).toEqual({ ownerUserId: null });
  });

  it('only warns when the backup runs but a rebuild would come back short', async () => {
    const h = harness(BackupEngineClass.PLATFORM);
    await h.svc.settleReadiness([stale]);
    expect(h.deliver).toHaveBeenCalledTimes(1);
    expect(h.deliver.mock.calls[0][1]).toMatchObject({
      severity: 'warning',
      fingerprint: 'platform-readiness-weak',
    });
  });

  it('records nothing while every condition holds', async () => {
    const h = harness(BackupEngineClass.PLATFORM);
    await h.svc.settleReadiness([]);
    expect(h.record).not.toHaveBeenCalled();
  });
});

describe('a disk that is filling with the changes kept for a backup', () => {
  const notice = 'The storage of this database is 90% full.';
  const about = (h: ReturnType<typeof harness>) =>
    h.deliver.mock.calls.map(([kind, event]) => [kind, event.alertname]);

  it('rings once although the backup succeeds, and is over once there is room', async () => {
    const metadata: Record<string, unknown> = { notice };
    const h = harness(BackupEngineClass.DATABASE, metadata);
    await h.svc.settled('j1', BackupJobStatus.COMPLETED);
    await h.svc.settled('j1', BackupJobStatus.PARTIALLY_COMPLETED);
    expect(about(h)).toEqual([['fired', 'FluiDatabaseDiskFilling']]);
    expect(h.deliver.mock.calls[0][1]).toMatchObject({
      severity: 'critical',
      fluiKind: 'backup',
    });
    expect(h.deliver.mock.calls[0][1].annotations.summary).toContain(notice);
    expect(h.deliver.mock.calls[0][2]).toEqual({ ownerUserId: 'owner-1' });

    metadata.notice = null;
    await h.svc.settled('j1', BackupJobStatus.COMPLETED);
    expect(about(h)).toEqual([
      ['fired', 'FluiDatabaseDiskFilling'],
      ['resolved', 'FluiDatabaseDiskFilling'],
    ]);
  });

  it('rings beside the failure when the copy fails too', async () => {
    const h = harness(BackupEngineClass.DATABASE, { notice });
    await h.svc.settled('j1', BackupJobStatus.FAILED);
    expect(about(h)).toEqual([
      ['fired', 'FluiBackupFailed'],
      ['fired', 'FluiDatabaseDiskFilling'],
    ]);
  });

  it('stays open when nobody could look, and closes with its policy', async () => {
    const metadata: Record<string, unknown> = { notice };
    const h = harness(BackupEngineClass.DATABASE, metadata);
    await h.svc.settled('j1', BackupJobStatus.COMPLETED);
    delete metadata.notice;
    await h.svc.settled('j1', BackupJobStatus.COMPLETED);
    expect(h.deliver).toHaveBeenCalledTimes(1);
    await h.svc.policyDeleted({
      id: 'p1',
      name: 'nightly',
      engineClass: BackupEngineClass.DATABASE,
      userId: 'owner-1',
    } as never);
    expect(about(h).at(-1)).toEqual(['resolved', 'FluiDatabaseDiskFilling']);
  });

  it('says nothing of a database that has room', async () => {
    const h = harness(BackupEngineClass.DATABASE, { notice: null });
    await h.svc.settled('j1', BackupJobStatus.COMPLETED);
    expect(h.record).not.toHaveBeenCalled();
  });
});

describe('a backup that was stopped, not deleted', () => {
  const policy = {
    id: 'p1',
    name: 'nightly',
    engineClass: BackupEngineClass.DATABASE,
    userId: 'owner-1',
  } as never;

  it('leaves no alert open, and says why it is over', async () => {
    const h = harness(BackupEngineClass.DATABASE, {
      notice: 'It is 90% full.',
    });
    await h.svc.settled('j1', BackupJobStatus.FAILED);
    await h.svc.policyStopped(policy, 'was paused');
    expect(h.events.map((e) => [e.fingerprint, e.status])).toEqual([
      ['backup:p1', 'resolved'],
      ['backup-disk:p1', 'resolved'],
    ]);
    expect(h.deliver.mock.calls.at(-1)[1].annotations.summary).toBe(
      'Backup "nightly" was paused',
    );
  });

  it('opens none for a run that ends after it: nothing would close it', async () => {
    const h = harness(BackupEngineClass.DATABASE, {
      notice: 'It is 90% full.',
    });
    h.stopped.now = true;
    await h.svc.settled('j1', BackupJobStatus.FAILED);
    expect(h.record).not.toHaveBeenCalled();
  });
});
