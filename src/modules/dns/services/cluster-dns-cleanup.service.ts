import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DnsZoneEntity } from '../entities/dns-zone.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { DnsProviderFactory } from '../../providers/services/dns-provider.factory';
import { ClusterDnsReleaseService } from './cluster-dns-release.service';

const RELEASE_ATTEMPTS = 3;

@Injectable()
export class ClusterDnsCleanupService {
  private readonly logger = new Logger(ClusterDnsCleanupService.name);

  constructor(
    @InjectRepository(DnsZoneEntity)
    private readonly dnsZoneRepository: Repository<DnsZoneEntity>,
    private readonly dnsProviderFactory: DnsProviderFactory,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly release: ClusterDnsReleaseService,
  ) {}

  async deleteRecordsByClusterId(clusterId: string): Promise<number> {
    let deleted = await this.releaseRecords(clusterId);
    const zones = await this.dnsZoneRepository.find();
    for (const zone of zones) {
      deleted += await this.deleteRecordsInZone(zone, clusterId);
    }
    if (deleted > 0) {
      this.logger.log(
        `Removed ${deleted} DNS record(s) of cluster ${clusterId}`,
      );
    }
    return deleted;
  }

  /** Nothing finds these records again once the cluster is gone. */
  retryAfterMs = 5_000;

  /**
   * Not every provider keeps labels on a record: there, what the endpoints of
   * the cluster wrote is the only trace of it.
   */
  private async releaseRecords(clusterId: string): Promise<number> {
    try {
      const cluster = await this.clusters.findOne({
        where: { id: clusterId },
        relations: ['nodes'],
      });
      if (!cluster) return 0;
      let withdrawn = 0;
      for (let attempt = 1; ; attempt++) {
        const outcome = await this.release.release([cluster]);
        withdrawn += outcome.withdrawn.length;
        if (outcome.failed.length === 0) return withdrawn;
        for (const { fqdn, error } of outcome.failed) {
          this.logger.warn(`Failed to withdraw ${fqdn}: ${error}`);
        }
        if (attempt === RELEASE_ATTEMPTS) return withdrawn;
        await new Promise((resolve) =>
          setTimeout(resolve, this.retryAfterMs * attempt),
        );
      }
    } catch (err) {
      this.logger.warn(
        `Could not withdraw the records of cluster ${clusterId}: ${this.errMessage(err)}`,
      );
      return 0;
    }
  }

  private async deleteRecordsInZone(
    zone: DnsZoneEntity,
    clusterId: string,
  ): Promise<number> {
    const provider = this.dnsProviderFactory.forZone(zone);
    if (!provider) return 0;

    let records;
    try {
      records = await provider.listRecords(zone.providerZoneId);
    } catch (err) {
      this.logger.warn(
        `Failed to list DNS records on zone ${zone.zoneName}: ${this.errMessage(err)}`,
      );
      return 0;
    }

    const matching = records.filter((r) => {
      const labels = r.labels ?? {};
      return (
        labels['flui-cluster-id'] === clusterId &&
        labels['managed-by'] === 'flui-cloud'
      );
    });

    let deleted = 0;
    for (const record of matching) {
      try {
        await provider.deleteRecord(zone.providerZoneId, record.recordId);
        deleted++;
        this.logger.log(
          `Deleted DNS record ${record.type} ${record.name} -> ${record.value} from zone ${zone.zoneName} (cluster ${clusterId})`,
        );
      } catch (err) {
        this.logger.warn(
          `Failed to delete DNS record ${record.recordId} from zone ${zone.zoneName}: ${this.errMessage(err)}`,
        );
      }
    }
    return deleted;
  }

  private errMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }
}
