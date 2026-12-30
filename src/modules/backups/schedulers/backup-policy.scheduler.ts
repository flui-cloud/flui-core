import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThanOrEqual, Repository, IsNull, Not } from 'typeorm';
import { CronExpressionParser } from 'cron-parser';
import { BackupPolicyEntity } from '../entities/backup-policy.entity';
import { BackupPolicyStatus } from '../enums/backup-policy-status.enum';
import { BackupAlertService } from '../services/backup-alert.service';
import { BackupJobsService } from '../services/backup-jobs.service';
import { BackupJobTriggerType } from '../enums/backup-job.enum';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  DeletedSource,
  PolicySourceApplication,
  SOURCE_DELETED,
  deletedSourceOf,
  markSourceDeleted,
} from '../utils/deleted-application-backups.util';
import {
  CLUSTER_GONE_REASON,
  PolicyClusterVerdict,
  platformPolicyHome,
  policyClusterVerdict,
  resumedOnLiveCluster,
} from '../utils/policy-cluster.util';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import {
  LIVE_CONTROL_ORDER,
  liveControlWhere,
} from '../../infrastructure/clusters/utils/live-control-cluster.util';

@Injectable()
export class BackupPolicyScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(BackupPolicyScheduler.name);

  constructor(
    @InjectRepository(BackupPolicyEntity)
    private readonly policyRepo: Repository<BackupPolicyEntity>,
    private readonly jobsService: BackupJobsService,
    @InjectRepository(ClusterEntity)
    private readonly clusterRepo: Repository<ClusterEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly appRepo: Repository<ApplicationEntity>,
    @Optional() private readonly alerts?: BackupAlertService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async tick(): Promise<void> {
    const now = new Date();
    await this.adoptPlatformPoliciesOrLog(now);
    const due = await this.policyRepo.find({
      where: {
        enabled: true,
        status: BackupPolicyStatus.ACTIVE,
        cronSchedule: Not(IsNull()),
        nextRunAt: LessThanOrEqual(now),
      },
    });
    if (due.length === 0) return;
    const clusters = await this.clustersOf(due);
    const applications = await this.applicationsOf(due);

    for (const policy of due) {
      try {
        const verdict = this.verdictFor(policy, clusters);
        if (verdict === 'retire') {
          await this.retire(policy, now);
          continue;
        }
        if (verdict === 'skip') {
          await this.policyRepo.update(policy.id, {
            nextRunAt: this.computeNextRun(policy.cronSchedule, now),
          });
          this.logger.warn(
            `[backup-scheduler] skipped policy=${policy.id}: cluster ${policy.clusterId} is lost`,
          );
          continue;
        }
        const source = deletedSourceOf(policy, applications);
        if (source) {
          await this.closeForDeletedSource(policy, source, now);
          continue;
        }
        // Anti-double-fire: lastRunAt close enough to now → skip and recompute
        if (
          policy.lastRunAt &&
          now.getTime() - policy.lastRunAt.getTime() < 60_000
        ) {
          await this.policyRepo.update(policy.id, {
            nextRunAt: this.computeNextRun(policy.cronSchedule, now),
          });
          continue;
        }

        const nextRunAt = this.computeNextRun(policy.cronSchedule, now);
        if (!(await this.claim(policy, now, nextRunAt))) continue;
        try {
          await this.jobsService.createOnDemand(
            policy.userId,
            { policyId: policy.id },
            BackupJobTriggerType.SCHEDULED,
          );
        } catch (err) {
          await this.unclaim(policy, nextRunAt);
          throw err;
        }
        this.logger.log(
          `[backup-scheduler] enqueued policy=${policy.id} cron=${policy.cronSchedule}`,
        );
      } catch (err: any) {
        this.logger.error(
          `[backup-scheduler] failed policy=${policy.id}: ${err?.message ?? err}`,
        );
      }
    }
  }

  /**
   * Moves the run forward in the same statement that checks it is still due,
   * so of two copies of the API reading the policy together only one fires it.
   */
  private async claim(
    policy: BackupPolicyEntity,
    now: Date,
    nextRunAt: Date,
  ): Promise<boolean> {
    const claimed = await this.policyRepo.update(
      { id: policy.id, nextRunAt: LessThanOrEqual(now) },
      { lastRunAt: now, nextRunAt },
    );
    return (claimed.affected ?? 0) > 0;
  }

  /** A run that could not be queued stays due for the next tick. */
  private async unclaim(
    policy: BackupPolicyEntity,
    claimedNextRunAt: Date,
  ): Promise<void> {
    await this.policyRepo.update(
      { id: policy.id, nextRunAt: claimedNextRunAt },
      {
        lastRunAt: policy.lastRunAt ?? (null as never),
        nextRunAt: policy.nextRunAt,
      },
    );
  }

  /**
   * Nothing else ever writes `nextRunAt`: `create` leaves it null and `tick`
   * only selects rows where it is already due, so a policy is born unable to
   * become due. Every scheduled backup on an installation waits forever, while
   * the policy reads enabled and active.
   *
   * This used to say it ran "on app boot via init() helper called from module".
   * There was no such helper and no caller.
   */
  onApplicationBootstrap(): void {
    void this.adoptPlatformPoliciesOrLog(new Date())
      .then(() => this.retireGoneClusterPolicies())
      .catch((err: Error) =>
        this.logger.error(
          `[backup-scheduler] retiring policies of deleted clusters failed: ${err.message}`,
        ),
      );
    void this.closeDeletedSourcePolicies().catch((err: Error) =>
      this.logger.error(
        `[backup-scheduler] pausing policies of deleted applications failed: ${err.message}`,
      ),
    );
    void this.backfillNextRun().catch((err: Error) =>
      this.logger.error(
        `[backup-scheduler] backfill of nextRunAt failed: ${err.message}`,
      ),
    );
  }

  /** Computes `nextRunAt` for any policy that has a cron but no next run. */
  async backfillNextRun(): Promise<void> {
    const policies = await this.policyRepo.find({
      where: {
        enabled: true,
        cronSchedule: Not(IsNull()),
        nextRunAt: IsNull(),
      },
    });
    for (const p of policies) {
      try {
        await this.policyRepo.update(p.id, {
          nextRunAt: this.computeNextRun(p.cronSchedule, new Date()),
        });
      } catch (err: any) {
        this.logger.warn(
          `[backup-scheduler] backfill failed policy=${p.id}: ${err?.message}`,
        );
      }
    }
  }

  /**
   * A platform restore retires the old control cluster's row, and the policy
   * of the platform backup still names it. Left there it is paused as gone at
   * the next start, and the restored installation backs itself up no more.
   * Run on every tick too, because at boot the new control cluster's row may
   * not be written yet.
   */
  async adoptPlatformPolicies(now = new Date()): Promise<number> {
    const policies = await this.policyRepo.find({
      where: { engineClass: BackupEngineClass.PLATFORM },
    });
    if (policies.length === 0) return 0;
    const live = await this.clusterRepo.findOne({
      where: liveControlWhere(),
      order: LIVE_CONTROL_ORDER,
    });
    const clusters = await this.clustersOf(policies);
    let adopted = 0;
    for (const policy of policies) {
      const home = platformPolicyHome(
        policy,
        clusters.get(policy.clusterId) ?? null,
        live?.id ?? null,
      );
      if (!home) continue;
      const resumed = resumedOnLiveCluster(policy, now);
      await this.policyRepo.update(
        { id: policy.id },
        {
          clusterId: home,
          ...(resumed
            ? { ...resumed, nextRunAt: resumed.nextRunAt ?? (null as never) }
            : {}),
        },
      );
      this.logger.warn(
        `[backup-scheduler] platform policy=${policy.id} moved from the retired control cluster ${policy.clusterId} to ${home}${resumed ? ', resumed' : ''}`,
      );
      adopted++;
    }
    return adopted;
  }

  private async adoptPlatformPoliciesOrLog(now: Date): Promise<void> {
    try {
      await this.adoptPlatformPolicies(now);
    } catch (err) {
      this.logger.error(
        `[backup-scheduler] moving the platform policy to the live control cluster failed: ${(err as Error).message}`,
      );
    }
  }

  /** Retires active policies whose cluster is already gone, at boot. */
  async retireGoneClusterPolicies(now = new Date()): Promise<number> {
    const active = await this.policyRepo.find({
      where: { enabled: true, status: BackupPolicyStatus.ACTIVE },
    });
    const clusters = await this.clustersOf(active);
    let retired = 0;
    for (const policy of active) {
      if (this.verdictFor(policy, clusters) !== 'retire') continue;
      await this.retire(policy, now);
      retired++;
    }
    return retired;
  }

  /**
   * Deleting an application pauses its policies at that moment only: this
   * catches those deleted before that existed, or whose pause failed.
   */
  async closeDeletedSourcePolicies(now = new Date()): Promise<number> {
    const active = await this.policyRepo.find({
      where: { enabled: true, status: BackupPolicyStatus.ACTIVE },
    });
    const applications = await this.applicationsOf(active);
    let closed = 0;
    for (const policy of active) {
      const source = deletedSourceOf(policy, applications);
      if (!source) continue;
      await this.closeForDeletedSource(policy, source, now);
      closed++;
    }
    return closed;
  }

  private async closeForDeletedSource(
    policy: BackupPolicyEntity,
    source: DeletedSource,
    now: Date,
  ): Promise<void> {
    markSourceDeleted(policy, source, source.deletedAt ?? now);
    await this.policyRepo.save(policy);
    this.logger.warn(
      `[backup-scheduler] paused policy=${policy.id}: application ${source.name} (${source.id}) was deleted`,
    );
    await this.alerts?.policyStopped(policy, SOURCE_DELETED);
  }

  /**
   * Paused rather than deleted: its backups stay restorable, and a person can
   * still see why it stopped. Nothing runs against a cluster that is gone.
   */
  private async retire(policy: BackupPolicyEntity, now: Date): Promise<void> {
    policy.enabled = false;
    policy.status = BackupPolicyStatus.PAUSED;
    policy.nextRunAt = null as never;
    policy.metadata = {
      ...policy.metadata,
      pausedReason: CLUSTER_GONE_REASON,
      pausedAt: now.toISOString(),
    };
    await this.policyRepo.save(policy);
    this.logger.warn(
      `[backup-scheduler] paused policy=${policy.id}: cluster ${policy.clusterId} no longer exists`,
    );
    await this.alerts?.policyStopped(
      policy,
      'stopped: its cluster no longer exists',
    );
  }

  private verdictFor(
    policy: BackupPolicyEntity,
    clusters: Map<string, ClusterEntity>,
  ): PolicyClusterVerdict {
    if (!policy.clusterId) return 'run';
    return policyClusterVerdict(clusters.get(policy.clusterId) ?? null);
  }

  private async clustersOf(
    policies: BackupPolicyEntity[],
  ): Promise<Map<string, ClusterEntity>> {
    const ids = [...new Set(policies.map((p) => p.clusterId).filter(Boolean))];
    if (ids.length === 0) return new Map();
    const found = await this.clusterRepo.find({
      where: { id: In(ids) },
      withDeleted: true,
    });
    return new Map(found.map((c) => [c.id, c]));
  }

  private async applicationsOf(
    policies: BackupPolicyEntity[],
  ): Promise<Map<string, PolicySourceApplication>> {
    const ids = [
      ...new Set(
        policies.flatMap((p) => p.scopeSelector?.applicationIds ?? []),
      ),
    ];
    if (ids.length === 0) return new Map();
    const found = await this.appRepo.find({
      where: { id: In(ids) },
      select: { id: true, name: true, status: true, deletedAt: true },
    });
    return new Map(found.map((a) => [a.id, a]));
  }

  private computeNextRun(cron: string, from: Date): Date {
    const interval = CronExpressionParser.parse(cron, {
      currentDate: from,
      tz: 'UTC',
    });
    return interval.next().toDate();
  }
}
