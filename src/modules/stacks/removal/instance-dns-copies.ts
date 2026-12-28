import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DnsZoneReplicaEntity } from '../../dns/entities/dns-zone-replica.entity';
import { DnsZoneEntity } from '../../dns/entities/dns-zone.entity';
import { recordFqdn, recordsOf } from '../../dns/utils/dns-release.core';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { DnsProviderFactory } from '../../providers/core/factories/dns-provider.factory';
import { describeError } from '../../shared/utils/error.util';
import { isNamedAfter } from '../core/instance-removal.core';
import { Remain } from './removal-scope';

const COPY = 'copy of a DNS record';

/**
 * The copies of a zone at other providers. Flui asks them to follow and does
 * not wait for them, so what they still answer is only told.
 */
@Injectable()
export class InstanceDnsCopies {
  private readonly logger = new Logger(InstanceDnsCopies.name);

  constructor(
    @InjectRepository(DnsZoneReplicaEntity)
    private readonly replicas: Repository<DnsZoneReplicaEntity>,
    private readonly dnsProviders: DnsProviderFactory,
  ) {}

  /** The names an earlier pass found there. */
  written(remains: Remain[], zone: DnsZoneEntity): string[] {
    return remains
      .filter(
        (r) => r.kind === COPY && r.where?.startsWith(`${zone.zoneName} `),
      )
      .map((r) => r.name);
  }

  async of(
    zone: DnsZoneEntity,
    names: string[],
    cluster: ClusterEntity,
    code: string,
  ): Promise<Remain[]> {
    const left: Remain[] = [];
    for (const { dnsProvider, providerZoneId } of await this.replicas.find({
      where: { dnsZoneId: zone.id },
    })) {
      const tell = (name: string, reason: string) =>
        left.push({
          kind: COPY,
          name,
          where: `${zone.zoneName} at ${dnsProvider}`,
          outside: true,
          reason,
        });
      try {
        const records = await this.dnsProviders
          .getDnsProviderOrFail(dnsProvider)
          .listRecords(providerZoneId);
        const answering = records
          .filter(recordsOf(cluster))
          .map((r) => recordFqdn(r.name, zone.zoneName))
          .filter((fqdn) => names.includes(fqdn) || isNamedAfter(fqdn, code));
        for (const fqdn of new Set(answering)) {
          tell(fqdn, 'This copy of the zone still answers with the cluster.');
        }
      } catch (error) {
        this.logger.warn(
          `${zone.zoneName} at ${dnsProvider} not read: ${describeError(error)}`,
        );
        for (const fqdn of new Set(names)) {
          tell(
            fqdn,
            'This copy of the zone did not answer, so it may still be there.',
          );
        }
      }
    }
    return left;
  }
}
