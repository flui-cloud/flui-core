import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ClusterDnsZoneEntity } from '../../dns/entities/cluster-dns-zone.entity';
import {
  ClusterEntity,
  isControlClusterType,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { BackupPolicyEntity } from '../entities/backup-policy.entity';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { BackupJobRepository } from '../repositories/backup-job.repository';
import {
  PlatformReadinessInput,
  READINESS_BLOCKERS,
  ReadinessCondition,
  conditionsWorthAnAlert,
  evaluatePlatformReadiness,
} from '../utils/platform-readiness.util';
import { BackupAlertService } from './backup-alert.service';
import { ClusterDecisionsService } from './cluster-decisions.service';

export interface PlatformReadiness {
  ready: boolean;
  checkedAt: string;
  conditions: ReadinessCondition[];
}

@Injectable()
export class PlatformReadinessService {
  private readonly logger = new Logger(PlatformReadinessService.name);

  constructor(
    @InjectRepository(BackupPolicyEntity)
    private readonly policies: Repository<BackupPolicyEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    @InjectRepository(ClusterDnsZoneEntity)
    private readonly zones: Repository<ClusterDnsZoneEntity>,
    private readonly jobs: BackupJobRepository,
    private readonly decisions: ClusterDecisionsService,
    private readonly alerts: BackupAlertService,
  ) {}

  async check(now: Date = new Date()): Promise<PlatformReadiness> {
    const conditions = evaluatePlatformReadiness(await this.gather());
    return {
      ready: conditions.every((c) => c.ok),
      checkedAt: now.toISOString(),
      conditions,
    };
  }

  /** Flui's own backup is set up, and has succeeded at least once. */
  async hasUsableBackup(): Promise<boolean> {
    const input = await this.gather();
    return (
      !!input.policy?.lastSuccessAt &&
      evaluatePlatformReadiness(input).every(
        (c) => c.ok || !READINESS_BLOCKERS.includes(c.id),
      )
    );
  }

  @Cron(process.env.FLUI_PLATFORM_READINESS_CRON || '23 * * * *')
  async watch(now: Date = new Date()): Promise<void> {
    try {
      await this.alerts.settleReadiness(
        conditionsWorthAnAlert(await this.gather(), now),
        now,
      );
    } catch (error) {
      this.logger.warn(
        `Platform readiness not checked: ${(error as Error).message}`,
      );
    }
  }

  private async gather(): Promise<PlatformReadinessInput> {
    const [clusters, policy] = await Promise.all([
      this.clusters.find({ where: { deletedAt: IsNull() } }),
      this.platformPolicy(),
    ]);
    const control = clusters.find((c) => isControlClusterType(c.clusterType));
    const [lastJob, lastAddedAt, undecided] = await Promise.all([
      policy ? this.jobs.findLastCompletedByPolicy(policy.id) : null,
      this.lastAddedAt(),
      this.decisions.forClusters(clusters.map((c) => c.id)),
    ]);

    return {
      controlProvider: control?.provider ?? null,
      policy: policy && {
        id: policy.id,
        enabled: policy.enabled,
        recipient: policy.metadata?.platform?.recipient ?? null,
        lastSuccessAt: lastJob?.finishedAt ?? null,
        sameProviderAccepted: policy.metadata?.sameProviderAck === true,
      },
      destinations: (policy?.destinations ?? [])
        .filter((d) => d.enabled && d.destination)
        .map((d) => ({
          name: d.destination.name,
          provider: d.destination.provider,
          endpoint: d.destination.endpoint,
        })),
      lastAddedAt,
      undecidedVolumes: [...undecided.values()].reduce(
        (sum, items) => sum + items.length,
        0,
      ),
    };
  }

  private async platformPolicy(): Promise<BackupPolicyEntity | null> {
    const found = await this.policies.find({
      where: { engineClass: BackupEngineClass.PLATFORM },
      relations: { destinations: { destination: true } },
      order: { createdAt: 'DESC' },
    });
    return found.find((p) => p.enabled) ?? found[0] ?? null;
  }

  private async lastAddedAt(): Promise<Date | null> {
    const newest = await Promise.all([
      this.apps.findOne({
        where: { deletedAt: IsNull() },
        order: { createdAt: 'DESC' },
      }),
      this.policies.findOne({ where: {}, order: { createdAt: 'DESC' } }),
      this.zones.findOne({ where: {}, order: { createdAt: 'DESC' } }),
    ]);
    const times = newest
      .map((row) => row?.createdAt)
      .filter((t): t is Date => !!t)
      .map((t) => new Date(t).getTime());
    return times.length ? new Date(Math.max(...times)) : null;
  }
}
