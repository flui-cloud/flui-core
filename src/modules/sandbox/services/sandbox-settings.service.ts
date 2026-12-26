import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
  isControlClusterType,
} from '../../infrastructure/clusters/entities/cluster.entity';
import {
  SandboxSettingsEntity,
  SANDBOX_SETTINGS_ROW,
} from '../entities/sandbox-settings.entity';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../entities/sandbox-tenant.entity';
import { SandboxSettingsDto } from '../dto/sandbox-settings.dto';
import { SandboxSeatLimit } from '../gate/sandbox-seat-limit';
import { applySandboxOverrides, SandboxOverrides } from '../sandbox-overrides';
import {
  loadSandboxConfig,
  loadTrialConfig,
  sandboxEnvironmentSettings,
} from '../sandbox.config';
import { requestTokenHash } from '../trial/sandbox-trial-request-token';

const REFRESH_MS = 15_000;

export function overridesOf(
  row: SandboxSettingsEntity | null,
): SandboxOverrides {
  const out: SandboxOverrides = {};
  if (row?.acceptingClaims !== null && row?.acceptingClaims !== undefined) {
    out.acceptingClaims = row.acceptingClaims;
  }
  if (row?.clusterId) out.clusterId = row.clusterId;
  if (row?.maxSlots !== null && row?.maxSlots !== undefined) {
    out.maxSlots = row.maxSlots;
  }
  if (row?.trialRequestUrl) out.trialRequestUrl = row.trialRequestUrl;
  if (row?.trialRequestTokenHash) {
    out.trialRequestTokenHash = row.trialRequestTokenHash;
  }
  return out;
}

/**
 * Pause, guests' cluster and number of areas, changed by an owner while the
 * installation runs. The environment stays the default; a stored value wins.
 * Every replica reads the row on start and every few seconds after, so a change
 * made through one is in force on all of them without a restart.
 */
@Injectable()
export class SandboxSettingsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SandboxSettingsService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    @InjectRepository(SandboxSettingsEntity)
    private readonly rows: Repository<SandboxSettingsEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(SandboxTenantEntity)
    private readonly tenants: Repository<SandboxTenantEntity>,
    @Optional() private readonly limit?: SandboxSeatLimit,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async refresh(): Promise<void> {
    try {
      applySandboxOverrides(overridesOf(await this.row()));
    } catch (error) {
      this.logger.warn(
        `Sandbox settings not read, the last ones known stay in force: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async view(): Promise<SandboxSettingsDto> {
    const env = sandboxEnvironmentSettings();
    const envTrial = loadTrialConfig(process.env);
    const row = await this.row();
    const clusterId = row?.clusterId ?? env.clusterId;
    const [cluster, claimedAreas] = await Promise.all([
      clusterId
        ? this.clusters.findOne({
            where: { id: clusterId },
            select: { id: true, name: true, status: true },
          })
        : null,
      this.tenants.count({ where: { state: SandboxTenantState.CLAIMED } }),
    ]);
    return {
      enabled: loadSandboxConfig().enabled,
      acceptingClaims: row?.acceptingClaims ?? env.acceptingClaims,
      acceptingClaimsSource: sourceOf(row?.acceptingClaims),
      clusterId,
      clusterName: cluster?.name ?? null,
      clusterStatus: cluster?.status ?? null,
      clusterSource: sourceOf(row?.clusterId),
      maxSlots: row?.maxSlots ?? env.maxSlots,
      maxSlotsSource: sourceOf(row?.maxSlots),
      slotsInMemory: (await this.limit?.inMemory()) ?? null,
      claimedAreas,
      trialRequestUrl: row?.trialRequestUrl ?? envTrial.requestUrl,
      trialRequestUrlSource: sourceOf(row?.trialRequestUrl),
      trialRequestToken: !!(
        row?.trialRequestTokenHash ?? envTrial.requestTokenHash
      ),
      trialRequestTokenSource: sourceOf(row?.trialRequestTokenHash),
      updatedAt: row?.updatedAt?.toISOString() ?? null,
    };
  }

  async update(
    change: {
      acceptingClaims?: boolean | null;
      maxSlots?: number | null;
      trialRequestUrl?: string | null;
      trialRequestToken?: string | null;
    },
    userId: string | null,
  ): Promise<SandboxSettingsDto> {
    const row = await this.ensureRow();
    if (change.acceptingClaims !== undefined) {
      row.acceptingClaims = change.acceptingClaims;
    }
    if (change.maxSlots !== undefined) row.maxSlots = change.maxSlots;
    if (change.trialRequestUrl !== undefined) {
      row.trialRequestUrl = change.trialRequestUrl?.trim() || null;
    }
    if (change.trialRequestToken !== undefined) {
      row.trialRequestTokenHash = tokenFingerprint(change.trialRequestToken);
    }
    row.updatedBy = userId;
    await this.rows.save(row);
    await this.refresh();
    this.logger.log(
      `Sandbox settings changed: accepting ${String(row.acceptingClaims ?? 'environment')}, slots ${String(row.maxSlots ?? 'environment')}, request page ${row.trialRequestUrl ? 'set' : 'environment'}, request token ${row.trialRequestTokenHash ? 'set' : 'environment'}`,
    );
    return this.view();
  }

  /**
   * Where new guest areas are built and taken. Areas still waiting on the old
   * cluster are retired by the reserve's usual recycling; areas guests hold
   * stay where they are until they end, which is why moving with any held
   * needs `force`.
   */
  async setCluster(
    clusterId: string | null,
    userId: string | null,
    force = false,
  ): Promise<SandboxSettingsDto> {
    if (clusterId) {
      const cluster = await this.clusters.findOne({ where: { id: clusterId } });
      if (!cluster || cluster.status === ClusterStatus.DELETED) {
        throw new NotFoundException(`No cluster ${clusterId}`);
      }
      if (isControlClusterType(cluster.clusterType)) {
        throw new BadRequestException(
          `Cluster ${cluster.name} is the control cluster, which holds the installation's database and keys; guests run code nobody reviewed, so they go on a workload cluster.`,
        );
      }
      if (cluster.status !== ClusterStatus.READY) {
        throw new BadRequestException(
          `Cluster ${cluster.name} is ${String(cluster.status)}; guests can be moved to a ready cluster only.`,
        );
      }
    }
    const current = (await this.view()).clusterId;
    const next = clusterId ?? sandboxEnvironmentSettings().clusterId;
    if (current && next !== current && !force) {
      const held = await this.tenants.count({
        where: { state: SandboxTenantState.CLAIMED, clusterId: current },
      });
      if (held > 0) {
        throw new ConflictException({
          statusCode: 409,
          code: 'SANDBOX_AREAS_HELD',
          held,
          message: `${held} guest area(s) are held on the current cluster. They would stay there until they end; repeat with force to move anyway.`,
        });
      }
    }
    const row = await this.ensureRow();
    row.clusterId = clusterId;
    row.updatedBy = userId;
    await this.rows.save(row);
    await this.refresh();
    this.logger.log(
      `Guests' cluster is now ${next ?? 'none'}${clusterId ? '' : ' (from the environment)'}`,
    );
    return this.view();
  }

  private row(): Promise<SandboxSettingsEntity | null> {
    return this.rows.findOne({ where: { id: SANDBOX_SETTINGS_ROW } });
  }

  private async ensureRow(): Promise<SandboxSettingsEntity> {
    return (
      (await this.row()) ??
      this.rows.create({
        id: SANDBOX_SETTINGS_ROW,
        acceptingClaims: null,
        clusterId: null,
        maxSlots: null,
        trialRequestUrl: null,
        trialRequestTokenHash: null,
        updatedBy: null,
      })
    );
  }
}

function tokenFingerprint(token: string | null): string | null {
  if (token === null) return null;
  const hash = requestTokenHash(token);
  if (!hash) {
    throw new BadRequestException(
      'The trial request token needs at least 32 characters.',
    );
  }
  return hash;
}

function sourceOf(value: unknown): 'set' | 'environment' {
  return value === null || value === undefined ? 'environment' : 'set';
}
