import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { SandboxTrialService } from './sandbox-trial.service';
import { SandboxGuestAccountsService } from './sandbox-guest-accounts.service';
import { SandboxTrialClosingService } from './sandbox-trial-closing.service';
import { SandboxTrialRequestsService } from './sandbox-trial-requests.service';
import { Cron, CronExpression } from '@nestjs/schedule';
import { SANDBOX_CONFIG, SandboxConfig } from '../sandbox.config';
import { SandboxCapacityService } from './sandbox-capacity.service';
import { SandboxReserveService } from './sandbox-reserve.service';
import { SandboxTenantService } from './sandbox-tenant.service';
import { SandboxPrepullService } from './sandbox-prepull.service';
import { SandboxNoticeService } from './sandbox-notice.service';
import { SandboxCapacityAlertService } from './sandbox-capacity-alert.service';
import { SandboxTenantState } from '../entities/sandbox-tenant.entity';
import { SandboxStorageQuotaService } from './sandbox-storage-quota.service';
import { SandboxSeatsService } from './sandbox-seats.service';
import { SandboxSleepService } from './sandbox-sleep.service';
import { SandboxWaitlistService } from './sandbox-waitlist.service';

/**
 * A pass builds sequentially, so this is also a time bound: eight builds is
 * about a quarter of an hour of one process doing nothing else. Past that the
 * next pass takes over, with a freshly-read demand rather than one from before.
 */

/**
 * The two loops that keep the demo honest: one deletes what is past its
 * deadline, the other builds back up to what the demand is asking for.
 *
 * They never run concurrently with themselves. A reaper that overlaps its own
 * previous run would try to delete the same namespace twice and log a failure
 * for work that was actually fine; a builder that overlaps would build past the
 * target and pay for tenancies nobody asked for.
 */
@Injectable()
export class SandboxSchedulerService {
  private readonly logger = new Logger(SandboxSchedulerService.name);
  private reaping = false;
  private refilling = false;
  private sweeping = false;
  private capping = false;
  private trialPass = false;
  private measuring = false;

  constructor(
    private readonly reserve: SandboxReserveService,
    private readonly capacity: SandboxCapacityService,
    private readonly tenants: SandboxTenantService,
    private readonly prepull: SandboxPrepullService,
    private readonly notice: SandboxNoticeService,
    private readonly capacityAlert: SandboxCapacityAlertService,
    private readonly storageQuotas: SandboxStorageQuotaService,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
    private readonly waitlist: SandboxWaitlistService,
    @Optional() private readonly trials?: SandboxTrialService,
    @Optional() private readonly accounts?: SandboxGuestAccountsService,
    @Optional() private readonly closing?: SandboxTrialClosingService,
    @Optional() private readonly requests?: SandboxTrialRequestsService,
    @Optional() private readonly seats?: SandboxSeatsService,
    @Optional() private readonly sleep?: SandboxSleepService,
  ) {}

  private warnedGone = false;

  /**
   * The sandbox clocks that work on the cluster rest while the configured one
   * is gone, saying so once rather than timing out against it every minute.
   */
  private async sandboxClusterThere(): Promise<boolean> {
    const there = await this.capacity.clusterAvailable().catch(() => true);
    if (!there && !this.warnedGone) {
      this.logger.warn(
        `The sandbox is on but its cluster ${this.config.clusterId ?? '(none set)'} is not there — its clocks rest until SANDBOX_CLUSTER_ID names a live cluster or the sandbox is turned off`,
      );
    }
    this.warnedGone = !there;
    return there;
  }

  /**
   * The second clock. Separate from the reaper on purpose: this one takes the
   * machines away and leaves the person their account, so a failure here must
   * not look like a failure to collect an expired area.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async sweepWorkloads(): Promise<void> {
    if (!this.config.enabled || this.sweeping) return;
    if (!(await this.sandboxClusterThere())) return;
    this.sweeping = true;
    try {
      await this.tenants.sweepExpiredWorkloads();
    } catch (error) {
      this.logger.error(
        `Workload sweep failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * The ceiling a guest is already told they have, made true on the disk.
   *
   * On a clock rather than at claim time because a tenancy has no directories
   * until the guest deploys something — and because a ceiling arriving a few
   * minutes late is worth far more than one that could fail a first deploy.
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async applyStorageCeilings(): Promise<void> {
    if (!this.config.enabled || this.capping) return;
    if (!(await this.sandboxClusterThere())) return;
    this.capping = true;
    try {
      await this.storageQuotas.apply();
    } catch (error) {
      this.logger.error(
        `Storage ceilings pass failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.capping = false;
    }
  }

  /**
   * The trials' own clock: reminders, the end, and the end's mail. Apart from
   * the reaper because it stops applications rather than deleting areas, and
   * because it needs the database only, not the guests' cluster.
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async keepTrials(): Promise<void> {
    if (!this.config.enabled || !this.trials || this.trialPass) return;
    this.trialPass = true;
    try {
      const done = {
        ...(await this.trials.runPass()),
        ...(await this.closing?.runPass()),
        asleep: (await this.sleep?.sleepIdle()) ?? 0,
        invited: (await this.requests?.inviteWaiting()) ?? 0,
      };
      const said = Object.entries(done)
        .filter(([, count]) => count > 0)
        .map(([what, count]) => `${count} ${what}`);
      if (said.length > 0) this.logger.log(`Trials: ${said.join(', ')}`);
    } catch (error) {
      this.logger.error(
        `Trial pass failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.trialPass = false;
    }
  }

  /** How many spaces the memory really in use has room for, read again every minute. */
  @Cron(CronExpression.EVERY_MINUTE)
  async measureSeats(): Promise<void> {
    if (!this.config.enabled || !this.seats || this.measuring) return;
    if (!(await this.sandboxClusterThere())) return;
    this.measuring = true;
    try {
      await this.seats.measure();
    } catch (error) {
      this.logger.warn(
        `Memory of the guests' cluster not read: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.measuring = false;
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async deleteIdleGuests(): Promise<void> {
    if (!this.config.enabled) return;
    try {
      await this.accounts?.deleteIdle();
    } catch (error) {
      this.logger.error(
        `Idle guest sweep failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async reapExpired(): Promise<void> {
    if (!this.config.enabled || this.reaping) return;
    this.reaping = true;
    try {
      const expired = await this.reserve.findExpired();
      const stale = await this.reserve.findStale();
      const abandoned = await this.reserve.findAbandoned();
      const emptied = await this.tenants.findEmptyAreas();
      const work = [...expired, ...stale, ...abandoned, ...emptied];
      if (work.length > 0) {
        this.logger.log(
          `Reaping ${expired.length} expired, ${stale.length} unclaimed, ${abandoned.length} abandoned and ${emptied.length} emptied areas`,
        );
        for (const tenant of work) {
          await this.tenants.reap(tenant);
        }
      }
      // Every pass, after the reaping: a space freed this minute is offered
      // this minute, and so is one an expired offer or a raised ceiling left.
      await this.waitlist.offerFreedSlots();
    } catch (error) {
      this.logger.error(
        `Reaper failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.reaping = false;
    }
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async refillReserve(): Promise<void> {
    if (!this.config.enabled || this.refilling) return;
    if (!(await this.sandboxClusterThere())) return;
    if (!this.config.clusterId) {
      this.logger.warn('SANDBOX_CLUSTER_ID is not set — nothing is kept warm');
      return;
    }
    this.refilling = true;
    try {
      // Before building anything: if there is no room the refill has nothing to
      // do, and that is precisely the moment somebody should be told.
      await this.capacityAlert.check(this.config.clusterId);

      const first = await this.capacity.snapshot();
      if (first.target > first.warm) {
        this.logger.log(
          `Warm ${first.warm}, want ${first.target} (ceiling ${first.ceiling}). ${first.reason}`,
        );
      }

      // Re-asked before every build rather than computed once into a count.
      // A build takes two minutes, and in two minutes the answer can change:
      // somebody claims one, the reaper frees room, another process builds the
      // same thing. Asking again is one query and it is what keeps two API
      // replicas from each building the whole shortfall.
      for (let built = 0; built < this.config.maxBuildsPerPass; built++) {
        const missing = await this.capacity.missing();
        if (missing === 0) return;
        try {
          await this.tenants.provision(this.config.clusterId);
        } catch {
          // provision() already recorded why; stop the batch rather than hammer
          // a provider that is refusing us.
          return;
        }
      }
      this.logger.warn(
        `Stopped after ${this.config.maxBuildsPerPass} builds in one pass — demand is outrunning what one pass can build`,
      );
    } finally {
      this.refilling = false;
    }
  }

  /**
   * Keeps the images the guided path offers on the nodes.
   *
   * On a slow clock and outside the build path on purpose: a DaemonSet already
   * covers nodes that join later, and a guest waiting for an area must never be
   * waiting for a cache. Re-applied because the catalog can change under it.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async warmCatalogImages(): Promise<void> {
    if (!this.config.enabled) return;
    if (!(await this.sandboxClusterThere())) return;
    try {
      await this.prepull.warmImages();
    } catch (error) {
      // A cold cache costs seconds; it never costs correctness.
      this.logger.warn(
        `Pre-pull could not be applied: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * The trial notice every guest app sits behind. Often, because a guest app
   * whose notice is missing is refused rather than served without it.
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async keepTrialNotice(): Promise<void> {
    if (!this.config.enabled) return;
    if (!(await this.sandboxClusterThere())) return;
    try {
      await this.notice.ensure();
    } catch (error) {
      this.logger.error(
        `Trial notice could not be applied: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Rows whose teardown half-failed. FAILED is transient — the sweep picks it
   * up again next minute — so what is worth saying out loud once an hour is the
   * other one: the rows that gave the same answer often enough to be taken out
   * of the sweep, and are now waiting for a person.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async reportFailures(): Promise<void> {
    if (!this.config.enabled) return;
    if (!(await this.sandboxClusterThere())) return;
    const counts = await this.reserve.countByState();
    const parked = counts[SandboxTenantState.NEEDS_ATTENTION];
    if (parked > 0) {
      this.logger.warn(
        `${parked} sandbox tenancies stopped being retried and need a person: ` +
          'expire them with `flui sandbox expire <namespace>` once the reason is gone',
      );
    }
    if (counts[SandboxTenantState.FAILED] > 0) {
      this.logger.log(
        `${counts[SandboxTenantState.FAILED]} sandbox tenancies failed their last sweep and will be retried`,
      );
    }
  }
}
