import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  ClusterEntity,
  isControlClusterType,
} from '../infrastructure/clusters/entities/cluster.entity';
import {
  ClusterDnsReleaseService,
  isGoneCluster,
} from '../dns/services/cluster-dns-release.service';
import { DestinationReleaseService } from '../backups/services/destination-release.service';
import { releaseRefusal } from '../backups/utils/destination-release.util';
import {
  InstallationReleasePlan,
  InstallationReleaseResult,
  KeptDestination,
} from './installation-release.types';

/**
 * What an installation published outside itself, released while its API still
 * answers: once it is gone nothing can tell those records and buckets were
 * Flui's. DNS is always withdrawn; backups only on request.
 */
@Injectable()
export class InstallationReleaseService {
  private readonly logger = new Logger(InstallationReleaseService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly dnsRelease: ClusterDnsReleaseService,
    private readonly destinationRelease: DestinationReleaseService,
  ) {}

  async plan(): Promise<InstallationReleasePlan> {
    const clusters = await this.knownClusters();
    const destinations = await this.destinationRelease.all();
    const leaving = new Set(
      destinations.filter((d) => !releaseRefusal(d)).map((d) => d.id),
    );
    const dns = await this.dnsRelease.plan(clusters);
    const plans = [];
    for (const dest of destinations) {
      plans.push(await this.destinationRelease.planFor(dest, leaving));
    }
    return {
      controlCluster: controlClusterOf(clusters),
      clusters: dns.filter((c) => !c.gone || c.zones.length > 0),
      destinations: plans,
    };
  }

  async release(opts: {
    deleteBackups: boolean;
  }): Promise<InstallationReleaseResult> {
    const dns = await this.dnsRelease.release(await this.knownClusters());
    const destinations = await this.destinationRelease.all();
    const releasable = destinations.filter((d) => !releaseRefusal(d));
    const kept: KeptDestination[] = destinations
      .filter((d) => !opts.deleteBackups || releaseRefusal(d))
      .map((d) => ({
        destinationId: d.id,
        name: d.name,
        bucket: d.bucket,
        reason: releaseRefusal(d) ?? 'Backups were kept, as asked.',
      }));

    const results = [];
    if (opts.deleteBackups) {
      const leaving = new Set(releasable.map((d) => d.id));
      for (const dest of releasable) {
        try {
          results.push(await this.destinationRelease.releaseFor(dest, leaving));
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          this.logger.warn(
            `[installation-release] could not delete the backups of ${dest.name}: ${error}`,
          );
          results.push({
            destinationId: dest.id,
            name: dest.name,
            bucket: dest.bucket,
            pathPrefix: dest.pathPrefix ?? null,
            objectsDeleted: 0,
            bucketDeleted: false,
            bucketKeptBecause: null,
            policiesRemoved: 0,
            protectionsStopped: 0,
            backupsForgotten: 0,
            destinationRemoved: false,
            error,
          });
        }
      }
    }
    return {
      dns,
      backups: {
        deleted: opts.deleteBackups,
        destinations: results,
        kept,
      },
    };
  }

  private knownClusters(): Promise<ClusterEntity[]> {
    return this.clusters.find({
      relations: ['nodes'],
      order: { createdAt: 'ASC' },
    });
  }
}

function controlClusterOf(
  clusters: ClusterEntity[],
): InstallationReleasePlan['controlCluster'] {
  const live = clusters
    .filter((c) => isControlClusterType(c.clusterType) && !isGoneCluster(c))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return live[0] ? { id: live[0].id, name: live[0].name } : null;
}
