import { Injectable, NotFoundException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { dnsLeftOf } from '../../applications/utils/dns-left';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { ClusterDnsZoneEntity } from '../../dns/entities/cluster-dns-zone.entity';
import { DnsZoneEntity } from '../../dns/entities/dns-zone.entity';
import { AppEndpointReconciliationService } from '../../dns/services/app-endpoint-reconciliation.service';
import { AppEndpointService } from '../../dns/services/app-endpoint.service';
import {
  isLabelledFor,
  recordFqdn,
  recordsOf,
} from '../../dns/utils/dns-release.core';
import { EndpointStillServedError } from '../../dns/utils/endpoint-still-served.error';
import { resolveRecordName } from '../../dns/utils/resolve-record-name.util';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { DnsProviderFactory } from '../../providers/core/factories/dns-provider.factory';
import {
  DnsRecordInfo,
  DnsRecordType,
} from '../../providers/interfaces/dns-provider.interface';
import { describeError } from '../../shared/utils/error.util';
import { isNamedAfter } from '../core/instance-removal.core';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { InstanceDnsCopies } from './instance-dns-copies';
import { Remain, RemovalScope } from './removal-scope';

const DNS_RECORD = 'DNS record';
const ADDRESS_TYPES = [
  DnsRecordType.A,
  DnsRecordType.AAAA,
  DnsRecordType.CNAME,
];

/** A name whose address is already off the books. */
interface Known {
  fqdn: string;
  zoneName?: string;
  /** Written down when it was given or when its application was removed, so it was Flui's for certain. */
  sure: boolean;
}

/**
 * The addresses of an instance: route, certificate and DNS record. The row of
 * one is what remembers its name, so it goes only once the DNS provider has
 * been read and no longer answers with it.
 */
@Injectable()
export class InstanceAddressesRemoval {
  private readonly logger = new Logger(InstanceAddressesRemoval.name);

  constructor(
    @InjectRepository(AppEndpointEntity)
    private readonly rows: Repository<AppEndpointEntity>,
    @InjectRepository(DnsZoneEntity)
    private readonly zones: Repository<DnsZoneEntity>,
    @InjectRepository(ClusterDnsZoneEntity)
    private readonly assignments: Repository<ClusterDnsZoneEntity>,
    private readonly endpoints: AppEndpointService,
    private readonly reconciliation: AppEndpointReconciliationService,
    private readonly dnsProviders: DnsProviderFactory,
    private readonly copies: InstanceDnsCopies,
  ) {}

  /** What it leaves keeps its application: gone, nothing would know the record any more. */
  async clear(scope: RemovalScope): Promise<Remain[]> {
    const left: Remain[] = [];
    for (const { id } of await this.rowsOf(scope)) {
      left.push(...(await this.clearOne(id, scope)));
    }
    return left;
  }

  private rowsOf({ applications }: RemovalScope): Promise<AppEndpointEntity[]> {
    if (!applications.length) return Promise.resolve([]);
    return this.rows.find({
      where: { applicationId: In(applications.map((app) => app.id)) },
    });
  }

  private async clearOne(
    id: string,
    { cluster, clusterGone, instance }: RemovalScope,
  ): Promise<Remain[]> {
    const endpoint = await this.endpoints.getEndpoint(id).catch(goneAlready);
    if (!endpoint) return [];
    const { fqdn } = endpoint;
    const zone = endpoint.clusterDnsZone?.dnsZone;
    let copies: Remain[] = [];
    try {
      await this.reconciliation.deleteEndpointResources(id, {
        mustClear: !clusterGone,
        onlyOwnDns: true,
      });
      const shared = await this.endpoints.otherRoutesOnHost(endpoint);
      if (zone && !shared.length) {
        const left = await this.withdraw(
          zone,
          fqdn,
          cluster,
          [endpoint.dnsRecordType],
          true,
        );
        if (left) return [left];
        copies = await this.copies.of(zone, [fqdn], cluster, instance.code);
      }
    } catch (error) {
      if (error instanceof EndpointStillServedError) {
        this.logger.warn(describeError(error));
        return [
          {
            kind: 'address',
            name: fqdn,
            where: cluster.name,
            reason:
              'Its route could not be removed from the cluster, so it may still answer.',
          },
        ];
      }
      return [this.notConfirmed(fqdn, zone?.zoneName, error)];
    }
    await this.endpoints.deleteEndpoint(id).catch(goneAlready);
    return copies;
  }

  /**
   * Records whose address is already off the books: an application can go
   * while the DNS provider refuses. Known by the addresses the instance was
   * given, by what an earlier pass or the removal of the application wrote
   * down, and by the code that ends every other name Flui gives inside it.
   */
  async offTheBooks(scope: RemovalScope): Promise<Remain[]> {
    const { instance, cluster } = scope;
    const zones = await this.zones.find();
    const known = await this.knownOf(scope, zones);
    const standing = await this.rowsOf(scope);
    const left: Remain[] = [];
    for (const { fqdn, zoneName } of known.filter((k) => !zoneIn(zones, k))) {
      left.push({
        kind: DNS_RECORD,
        name: fqdn,
        where: zoneName,
        reason:
          'Its DNS zone is no longer connected to Flui, so Flui can neither remove it nor tell whether it is still there. Connect the zone again, or have an administrator stop waiting.',
        // Nothing Flui does can ever answer this one: an administrator who gives up has decided it.
        ...(instance.state === StackInstanceState.ABANDONED
          ? { outside: true as const }
          : {}),
      });
    }
    for (const zone of await this.zonesOf(cluster.id, zones, known)) {
      const here = known.filter((k) => zoneIn(zones, k)?.id === zone.id);
      left.push(
        ...(await this.clearZone(scope, zone, here, {
          usedByRow: standing.some((e) => isUnder(e.fqdn, zone.zoneName)),
        })),
        ...(await this.copies.of(
          zone,
          [
            ...here.map((k) => k.fqdn),
            ...this.copies.written(instance.remains, zone),
          ],
          cluster,
          instance.code,
        )),
      );
    }
    return left;
  }

  private async clearZone(
    { instance, cluster }: RemovalScope,
    zone: DnsZoneEntity,
    known: Known[],
    { usedByRow }: { usedByRow: boolean },
  ): Promise<Remain[]> {
    let records: DnsRecordInfo[];
    try {
      records = await this.listed(zone);
    } catch (error) {
      if (known.length) {
        return known.map((k) =>
          this.notConfirmed(k.fqdn, zone.zoneName, error),
        );
      }
      if (usedByRow) return [];
      this.logger.warn(`${zone.zoneName} not read: ${describeError(error)}`);
      return [
        {
          kind: 'DNS zone',
          name: zone.zoneName,
          outside: true,
          reason:
            'No address of this instance is known there, but its DNS provider did not answer, so Flui could not make sure.',
        },
      ];
    }
    const sure = new Set(known.filter((k) => k.sure).map((k) => k.fqdn));
    const names = new Set([
      ...known.map((k) => k.fqdn),
      ...records
        .map((r) => recordFqdn(r.name, zone.zoneName))
        .filter((fqdn) => isNamedAfter(fqdn, instance.code)),
    ]);
    const left: Remain[] = [];
    for (const fqdn of names) {
      if (await this.rows.exists({ where: { fqdn } })) continue;
      const still = await this.withdraw(
        zone,
        fqdn,
        cluster,
        ADDRESS_TYPES,
        sure.has(fqdn),
      ).catch((error) => this.notConfirmed(fqdn, zone.zoneName, error));
      if (still) left.push(still);
    }
    return left;
  }

  private async knownOf(
    { instance, applications }: RemovalScope,
    zones: DnsZoneEntity[],
  ): Promise<Known[]> {
    const noted = applications.flatMap(dnsLeftOf).map((fqdn) => ({
      fqdn,
      zoneName: zoneOver(fqdn, zones)?.zoneName,
      sure: true,
    }));
    const given = Object.values(instance.addresses ?? {}).flatMap((fqdn) => {
      const zone = zoneOver(fqdn, zones);
      return zone ? [{ fqdn, zoneName: zone.zoneName, sure: true }] : [];
    });
    const written = instance.remains
      .filter((r) => r.kind === DNS_RECORD)
      .map((r) => ({ fqdn: r.name, zoneName: r.where, sure: false }));
    const all = [
      ...new Map(
        [...written, ...given, ...noted].map((k) => [k.fqdn, k]),
      ).values(),
    ];
    const held = all.length
      ? await this.rows.find({ where: { fqdn: In(all.map((k) => k.fqdn)) } })
      : [];
    return all.filter((k) => !held.some((row) => row.fqdn === k.fqdn));
  }

  /** Those of the cluster, and any a name is known in. */
  private async zonesOf(
    clusterId: string,
    zones: DnsZoneEntity[],
    known: Known[],
  ): Promise<DnsZoneEntity[]> {
    const wanted = [
      ...(await this.assignments.find({ where: { clusterId } })).map(
        (a) => a.dnsZone,
      ),
      ...known.map((k) => zoneIn(zones, k)).filter((z) => !!z),
    ];
    return [...new Map(wanted.map((zone) => [zone.id, zone])).values()];
  }

  private listed(zone: DnsZoneEntity): Promise<DnsRecordInfo[]> {
    return this.dnsProviders
      .forZoneOrFail(zone)
      .listRecords(zone.providerZoneId);
  }

  /**
   * What the provider still answers at a name nobody else holds. What says
   * this cluster made it goes, and so does what only leads here when the name
   * is known for Flui's; otherwise a person has to judge. What leads elsewhere
   * was never ours, or is not any more.
   */
  private async withdraw(
    zone: DnsZoneEntity,
    fqdn: string,
    cluster: ClusterEntity,
    types: DnsRecordType[],
    sure: boolean,
  ): Promise<Remain | null> {
    const name = resolveRecordName(fqdn, zone.zoneName);
    const read = async () =>
      (await this.listed(zone)).filter(
        (r) => r.name === name && types.includes(r.type),
      );
    const leadsHere = recordsOf(cluster);
    const ours = sure
      ? leadsHere
      : (r: DnsRecordInfo) => isLabelledFor(r, cluster.id);
    let records = await read();
    if (records.some(ours)) {
      const provider = this.dnsProviders.forZoneOrFail(zone);
      for (const record of records.filter(ours)) {
        await provider.deleteRecord(zone.providerZoneId, record.recordId);
      }
      records = await read();
    }
    if (!records.some(leadsHere)) return null;
    const remain = { kind: DNS_RECORD, name: fqdn, where: zone.zoneName };
    return records.some(ours)
      ? {
          ...remain,
          reason: 'The DNS provider still answers with this cluster.',
        }
      : {
          ...remain,
          notOurs: true,
          reason:
            'It leads to this cluster but nothing says Flui made it, so Flui left it.',
        };
  }

  private notConfirmed(
    fqdn: string,
    zoneName: string | undefined,
    error: unknown,
  ): Remain {
    this.logger.warn(`${fqdn} not confirmed gone: ${describeError(error)}`);
    return {
      kind: DNS_RECORD,
      name: fqdn,
      where: zoneName,
      reason: 'The DNS provider did not confirm that it is gone.',
    };
  }
}

const isUnder = (fqdn: string, zoneName: string) =>
  fqdn === zoneName || fqdn.endsWith(`.${zoneName}`);

function zoneOver(
  fqdn: string,
  zones: DnsZoneEntity[],
): DnsZoneEntity | undefined {
  return zones
    .filter((zone) => isUnder(fqdn, zone.zoneName))
    .sort((a, b) => b.zoneName.length - a.zoneName.length)[0];
}

const zoneIn = (zones: DnsZoneEntity[], { zoneName }: Known) =>
  zones.find((zone) => zone.zoneName === zoneName);

function goneAlready(error: unknown): null {
  if (error instanceof NotFoundException) return null;
  throw error;
}
