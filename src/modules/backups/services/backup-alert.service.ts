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

export const BACKUP_FAILED_ALERT = 'FluiBackupFailed';
export const BACKUP_MISSED_ALERT = 'FluiBackupMissed';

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
    // A partial run is neither news nor a recovery: some of what it protects
    // was not copied, so it can close nothing, and it is not a failure either.
    if (!failed && status !== BackupJobStatus.COMPLETED) return;

    try {
      const job = await this.jobs.findOne({ where: { id: jobId } });
      if (!job?.policyId) return;
      await this.inTurn(job.policyId, () => this.settle(job, failed));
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
