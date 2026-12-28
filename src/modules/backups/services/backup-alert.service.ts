import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ModuleRef } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BackupJobEntity } from '../entities/backup-job.entity';
import { BackupPolicyEntity } from '../entities/backup-policy.entity';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { BackupJobStatus } from '../enums/backup-job.enum';
import { BackupPolicyStatus } from '../enums/backup-policy-status.enum';
import { AlertEventEntity } from '../../observability/entities/alert-event.entity';
import type { IncomingAlert } from '../../observability/services/alert-events.service';
import {
  READINESS_BLOCKERS,
  type ReadinessCondition,
} from '../utils/platform-readiness.util';

export const BACKUP_FAILED_ALERT = 'FluiBackupFailed';
export const BACKUP_MISSED_ALERT = 'FluiBackupMissed';
/** The disk of a database is filling with the changes its backup has not taken. */
export const DATABASE_DISK_FILLING_ALERT = 'FluiDatabaseDiskFilling';
export const PLATFORM_NOT_RECOVERABLE_ALERT = 'FluiPlatformNotRecoverable';

function backupSummary(
  policyName: string,
  failed: boolean,
  errorMessage: string | null | undefined,
): string {
  if (!failed) return `Backup "${policyName}" succeeded again`;
  const reason = errorMessage ? `: ${errorMessage}` : '';
  return `Backup "${policyName}" failed${reason}`;
}

/**
 * Turns the outcome of a backup run into the same alert every other alert is:
 * recorded as an event, rung and emailed through the alert routing. One episode
 * per policy — the first failure opens it, further failures keep it open
 * without telling anyone again, and the next complete success closes it. A
 * success with nothing open records nothing.
 *
 * Never throws: an alert that cannot be raised must not turn a finished backup
 * into a failed one.
 */
@Injectable()
export class BackupAlertService {
  private readonly logger = new Logger(BackupAlertService.name);
  private readonly turns = new Map<string, Promise<void>>();

  constructor(
    @InjectRepository(BackupJobEntity)
    private readonly jobs: Repository<BackupJobEntity>,
    @InjectRepository(BackupPolicyEntity)
    private readonly policies: Repository<BackupPolicyEntity>,
    @InjectRepository(AlertEventEntity)
    private readonly events: Repository<AlertEventEntity>,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  async settled(jobId: string, status: BackupJobStatus): Promise<void> {
    const failed = status === BackupJobStatus.FAILED;
    const partial = status === BackupJobStatus.PARTIALLY_COMPLETED;
    if (!failed && !partial && status !== BackupJobStatus.COMPLETED) return;

    try {
      const job = await this.jobs.findOne({ where: { id: jobId } });
      if (!job?.policyId) return;
      // A partial run is neither news nor a recovery: some of what it protects
      // was not copied, so it can close nothing, and it is not a failure
      // either. A continuous backup that saves no changes is one.
      const unsaved = partial && !!job.metadata?.changesNotSaved;
      const outcomes = [() => this.settleDisk(job, failed)];
      if (!partial || unsaved) {
        outcomes.unshift(() => this.settle(job, failed || unsaved));
      }
      const told = await Promise.allSettled(
        outcomes.map((tell) => this.inTurn(job.policyId, tell)),
      );
      for (const one of told) {
        if (one.status === 'rejected') throw one.reason;
      }
    } catch (error) {
      this.logger.warn(
        `Backup alert for job ${jobId} not raised: ${(error as Error).message}`,
      );
    }
  }

  /**
   * One outcome per policy at a time. Two runs failing together would each
   * find no open episode and each open one; in turn, the second finds the
   * first's and keeps it open instead.
   */
  private async inTurn(key: string, work: () => Promise<void>): Promise<void> {
    const current = (this.turns.get(key) ?? Promise.resolve()).then(work);
    const tail = current.catch(() => undefined);
    this.turns.set(key, tail);
    try {
      await current;
    } finally {
      if (this.turns.get(key) === tail) this.turns.delete(key);
    }
  }

  private async settle(job: BackupJobEntity, failed: boolean): Promise<void> {
    const policy = await this.policies.findOne({
      where: { id: job.policyId as string },
    });
    if (!policy) return;

    const fingerprint = `backup:${policy.id}`;
    const open = await this.events.findOne({
      where: { fingerprint, status: 'firing' },
      order: { startsAt: 'DESC' },
    });
    if (!failed && !open) return;
    if (failed && policy.enabled === false) return;

    const platform = policy.engineClass === BackupEngineClass.PLATFORM;
    const incoming = {
      fingerprint,
      status: failed ? ('firing' as const) : ('resolved' as const),
      startsAt: open?.startsAt ?? new Date(),
      endsAt: failed ? null : new Date(),
      alertname: BACKUP_FAILED_ALERT,
      severity: platform ? 'critical' : 'warning',
      fluiKind: 'backup',
      clusterId: policy.clusterId ?? null,
      labels: {
        alertname: BACKUP_FAILED_ALERT,
        policy: policy.name,
        engine: policy.engineClass,
      },
      annotations: {
        summary: backupSummary(policy.name, failed, job.errorMessage),
      },
    };

    await this.raise(incoming, platform ? null : policy.userId);
  }

  /** Apart from how the run ended: a full disk stops the database while its backups succeed. */
  private async settleDisk(
    job: BackupJobEntity,
    failed: boolean,
  ): Promise<void> {
    const notice = job.metadata?.notice as string | null | undefined;
    if (notice === undefined || (failed && !notice)) return;
    const policy = await this.policies.findOne({
      where: { id: job.policyId as string },
    });
    if (!policy) return;
    const fingerprint = `backup-disk:${policy.id}`;
    const open = await this.events.findOne({
      where: { fingerprint, status: 'firing' },
      order: { startsAt: 'DESC' },
    });
    if (Boolean(notice) === Boolean(open)) return;
    if (notice && policy.enabled === false) return;
    await this.raise(
      {
        fingerprint,
        status: notice ? 'firing' : 'resolved',
        startsAt: open?.startsAt ?? new Date(),
        endsAt: notice ? null : new Date(),
        alertname: DATABASE_DISK_FILLING_ALERT,
        severity: 'critical',
        fluiKind: 'backup',
        clusterId: policy.clusterId ?? null,
        labels: {
          alertname: DATABASE_DISK_FILLING_ALERT,
          policy: policy.name,
          engine: policy.engineClass,
        },
        annotations: {
          summary:
            notice || `The database of backup "${policy.name}" has room again`,
        },
      },
      policy.userId,
    );
  }

  async policyDeleted(policy: BackupPolicyEntity): Promise<void> {
    await this.policyStopped(policy, 'was deleted');
  }

  /**
   * Nothing would ever close its alerts: no run of a policy that is paused or
   * deleted settles again. In turn, so that a run ending now is over first.
   */
  async policyStopped(policy: BackupPolicyEntity, why: string): Promise<void> {
    await this.inTurn(policy.id, () => this.closeAll(policy, why));
  }

  private async closeAll(
    policy: BackupPolicyEntity,
    why: string,
  ): Promise<void> {
    const platform = policy.engineClass === BackupEngineClass.PLATFORM;
    const episodes = [
      [`backup:${policy.id}`, BACKUP_FAILED_ALERT],
      [`backup-missed:${policy.id}`, BACKUP_MISSED_ALERT],
      [`backup-disk:${policy.id}`, DATABASE_DISK_FILLING_ALERT],
    ];
    for (const [fingerprint, alertname] of episodes) {
      try {
        const open = await this.events.findOne({
          where: { fingerprint, status: 'firing' },
          order: { startsAt: 'DESC' },
        });
        if (!open) continue;
        await this.raise(
          {
            fingerprint,
            status: 'resolved',
            startsAt: open.startsAt,
            endsAt: new Date(),
            alertname,
            severity: platform ? 'critical' : 'warning',
            fluiKind: 'backup',
            clusterId: policy.clusterId ?? null,
            labels: {
              alertname,
              policy: policy.name,
              engine: policy.engineClass,
            },
            annotations: { summary: `Backup "${policy.name}" ${why}` },
          },
          platform ? null : policy.userId,
        );
      } catch (error) {
        this.logger.warn(
          `Alert ${fingerprint} not closed: ${(error as Error).message}`,
        );
      }
    }
  }

  /**
   * A scheduled run that never started is not a failure anybody hears of: no
   * job ends, so `settled` is never called. Each enabled policy whose next run
   * is overdue by more than the grace opens an episode of its own, closed once
   * the schedule moves on.
   */
  @Cron(process.env.FLUI_BACKUP_MISSED_CRON || '41 * * * *')
  async checkMissed(now: Date = new Date()): Promise<void> {
    try {
      const policies = await this.policies.find({
        where: { enabled: true, status: BackupPolicyStatus.ACTIVE },
      });
      for (const policy of policies) {
        await this.inTurn(`missed:${policy.id}`, () =>
          this.settleMissed(policy, now),
        );
      }
    } catch (error) {
      this.logger.warn(
        `Missed backups not checked: ${(error as Error).message}`,
      );
    }
  }

  private async settleMissed(
    policy: BackupPolicyEntity,
    now: Date,
  ): Promise<void> {
    const fingerprint = `backup-missed:${policy.id}`;
    const missed = isMissed(policy, now, missedGraceMs());
    const open = await this.events.findOne({
      where: { fingerprint, status: 'firing' },
      order: { startsAt: 'DESC' },
    });
    if (missed === Boolean(open)) return;
    const platform = policy.engineClass === BackupEngineClass.PLATFORM;
    await this.raise(
      {
        fingerprint,
        status: missed ? 'firing' : 'resolved',
        startsAt: open?.startsAt ?? now,
        endsAt: missed ? null : now,
        alertname: BACKUP_MISSED_ALERT,
        severity: platform ? 'critical' : 'warning',
        fluiKind: 'backup',
        clusterId: policy.clusterId ?? null,
        labels: {
          alertname: BACKUP_MISSED_ALERT,
          policy: policy.name,
          engine: policy.engineClass,
        },
        annotations: {
          summary: missed
            ? `Backup "${policy.name}" did not run when it was due`
            : `Backup "${policy.name}" runs on schedule again`,
        },
      },
      platform ? null : policy.userId,
    );
  }

  /**
   * Two episodes for the whole installation: a critical one while the platform
   * backup cannot run at all, a warning while it runs but a rebuild would come
   * back short. Each opens on its first failing condition and closes when its
   * conditions all hold; changes while it stays open are not news.
   */
  async settleReadiness(
    failing: ReadinessCondition[],
    now: Date = new Date(),
  ): Promise<void> {
    const blocking = failing.filter((c) => READINESS_BLOCKERS.includes(c.id));
    const weak = failing.filter((c) => !READINESS_BLOCKERS.includes(c.id));
    await this.settleReadinessEpisode(
      'platform-readiness',
      'critical',
      blocking,
      now,
    );
    await this.settleReadinessEpisode(
      'platform-readiness-weak',
      'warning',
      weak,
      now,
    );
  }

  private async settleReadinessEpisode(
    fingerprint: string,
    severity: 'critical' | 'warning',
    failing: ReadinessCondition[],
    now: Date,
  ): Promise<void> {
    await this.inTurn(fingerprint, async () => {
      const open = await this.events.findOne({
        where: { fingerprint, status: 'firing' },
        order: { startsAt: 'DESC' },
      });
      const broken = failing.length > 0;
      if (broken === Boolean(open)) return;
      const [summary, recovered] =
        severity === 'critical'
          ? [
              'Flui could not be rebuilt from its backup',
              'The platform backup can run again',
            ]
          : [
              'A rebuild of Flui from its backup would come back short',
              'A rebuild of Flui from its backup would bring everything back',
            ];
      await this.raise(
        {
          fingerprint,
          status: broken ? 'firing' : 'resolved',
          startsAt: open?.startsAt ?? now,
          endsAt: broken ? null : now,
          alertname: PLATFORM_NOT_RECOVERABLE_ALERT,
          severity,
          fluiKind: 'backup',
          clusterId: null,
          labels: { alertname: PLATFORM_NOT_RECOVERABLE_ALERT },
          annotations: broken
            ? {
                summary: `${summary}: ${failing.map((c) => c.says).join('; ')}`,
                description: failing
                  .flatMap((c) => (c.fix ? [c.fix] : []))
                  .join('\n'),
              }
            : { summary: recovered },
        },
        null,
      );
    });
  }

  private async raise(
    incoming: IncomingAlert,
    ownerUserId: string | null,
  ): Promise<void> {
    const { AlertEventsService } = await import(
      '../../observability/services/alert-events.service'
    );
    const { AlertRoutingService } = await import(
      '../../observability/services/alert-routing.service'
    );
    const recorder = this.moduleRef?.get(AlertEventsService, {
      strict: false,
    });
    const routing = this.moduleRef?.get(AlertRoutingService, {
      strict: false,
    });
    if (!recorder || !routing) return;

    const transitions = await recorder.record([incoming]);
    for (const { kind, event } of transitions) {
      void routing.deliver(kind, event, { ownerUserId });
    }
  }
}

function missedGraceMs(): number {
  const minutes = Number(process.env.FLUI_BACKUP_MISSED_GRACE_MINUTES ?? 120);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 120) * 60_000;
}

/** Due longer ago than the grace, with a schedule that should have moved it on. */
export function isMissed(
  policy: Pick<BackupPolicyEntity, 'cronSchedule' | 'nextRunAt'>,
  now: Date,
  graceMs: number,
): boolean {
  if (!policy.cronSchedule || !policy.nextRunAt) return false;
  return now.getTime() - new Date(policy.nextRunAt).getTime() > graceMs;
}
