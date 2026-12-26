import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../entities/sandbox-tenant.entity';
import { SANDBOX_CONFIG, SandboxConfig } from '../sandbox.config';
import { SandboxTrialLedger } from '../trial/sandbox-trial-ledger';
import { SandboxTrialAppsService } from './sandbox-trial-apps.service';

export type SpaceState = 'awake' | 'asleep';

/**
 * Puts a guest's space to sleep once nobody has acted in it for a while: every
 * application stopped, all data kept. Pressing a button wakes it, from Flui or
 * from the page an application answers with while it sleeps.
 */
@Injectable()
export class SandboxSleepService {
  private readonly logger = new Logger(SandboxSleepService.name);

  constructor(
    @InjectRepository(SandboxTenantEntity)
    private readonly tenants: Repository<SandboxTenantEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(AppEndpointEntity)
    private readonly endpoints: Repository<AppEndpointEntity>,
    private readonly apps: SandboxTrialAppsService,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
    @Optional() private readonly trials?: SandboxTrialLedger,
  ) {}

  /** Returns how many spaces had something stopped. */
  async sleepIdle(now = new Date()): Promise<number> {
    const { sleepAfterMs } = this.config;
    // On the short clocks an idle application is deleted instead.
    if (!sleepAfterMs || !this.config.trial.enabled) return 0;
    const held = await this.tenants.find({
      where: { state: SandboxTenantState.CLAIMED },
    });
    let asleep = 0;
    for (const area of held) {
      if (now.getTime() - lastUse(area) < sleepAfterMs) continue;
      const stopped = await this.apps.stopAll(area.userId);
      if (!stopped.length) continue;
      await this.tenants.update(
        { id: area.id, state: SandboxTenantState.CLAIMED },
        {
          asleepSince: area.asleepSince ?? now,
          sleepingAppIds: [...new Set([...area.sleepingAppIds, ...stopped])],
        },
      );
      asleep += 1;
      this.logger.log(
        `${area.namespace} went to sleep: ${stopped.length} application(s) stopped`,
      );
    }
    return asleep;
  }

  /** The caller's own space. Refused once their trial is over or suspended. */
  async wakeOf(userId: string, now = new Date()): Promise<void> {
    const area = await this.tenants.findOne({
      where: { userId, state: SandboxTenantState.CLAIMED },
    });
    if (area) await this.wake(area, now);
  }

  /** What a page at this address should say; an address nobody holds is just not asleep. */
  async stateOf(host: string): Promise<SpaceState> {
    return (await this.areaAt(host))?.asleepSince ? 'asleep' : 'awake';
  }

  /** Whoever has the address may wake what answers there: the page carries the button. */
  async wakeAt(host: string, now = new Date()): Promise<SpaceState> {
    const area = await this.areaAt(host);
    if (area) await this.wake(area, now);
    return this.stateOf(host);
  }

  private async wake(area: SandboxTenantEntity, now: Date): Promise<void> {
    const { asleepSince, sleepingAppIds: ids } = area;
    if (!asleepSince) return;
    if (area.userId) {
      this.trials?.assertOpen((await this.trials.forUser(area.userId)) ?? null);
    }
    // One winner: two people pressing the button start the space once.
    const { affected } = await this.tenants.update(
      {
        id: area.id,
        state: SandboxTenantState.CLAIMED,
        asleepSince: Not(IsNull()),
      },
      { asleepSince: null, sleepingAppIds: [], wokenAt: now },
    );
    if (!affected) return;
    const failed = await this.apps.start(ids);
    if (failed.length) {
      await this.tenants.update(
        { id: area.id, state: SandboxTenantState.CLAIMED },
        { asleepSince, sleepingAppIds: failed },
      );
    }
    this.logger.log(
      `${area.namespace} woke up: ${ids.length - failed.length} application(s) started, ${failed.length} did not`,
    );
  }

  private async areaAt(host: string): Promise<SandboxTenantEntity | null> {
    const fqdn = hostname(host);
    if (!fqdn) return null;
    const endpoint = await this.endpoints.findOne({ where: { fqdn } });
    if (!endpoint?.applicationId) return null;
    const app = await this.applications.findOne({
      where: { id: endpoint.applicationId },
      select: { id: true, clusterId: true, k8sNamespace: true },
    });
    if (!app) return null;
    return this.tenants.findOne({
      where: {
        clusterId: app.clusterId,
        namespace: app.k8sNamespace,
        state: SandboxTenantState.CLAIMED,
      },
    });
  }
}

function lastUse(
  area: Pick<
    SandboxTenantEntity,
    'lastActiveAt' | 'wokenAt' | 'claimedAt' | 'createdAt'
  >,
): number {
  return Math.max(
    ...[area.lastActiveAt, area.wokenAt, area.claimedAt, area.createdAt].map(
      (at) => at?.getTime() ?? 0,
    ),
  );
}

function hostname(host: string): string | null {
  const name = host.trim().toLowerCase().split(':')[0];
  return /^[a-z0-9.-]{1,253}$/.test(name) ? name : null;
}
