import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { DnsZoneEntity } from '../entities/dns-zone.entity';
import { ClusterDnsZoneEntity } from '../entities/cluster-dns-zone.entity';
import { AppEndpointEntity } from '../entities/app-endpoint.entity';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { DnsProviderFactory } from '../../providers/core/factories/dns-provider.factory';
import {
  DnsRecordInfo,
  DnsRecordType,
} from '../../providers/interfaces/dns-provider.interface';
import { resolveRecordName } from '../utils/resolve-record-name.util';
import { describeError } from '../../shared/utils/error.util';
import {
  ClusterDnsPlan,
  DnsReleaseOutcome,
  EndpointRecordClaim,
  RecordSelection,
  WildcardView,
  ZoneDnsPlan,
  groupRecords,
  ownAddresses,
  recordFqdn,
  selectClusterRecords,
} from '../utils/dns-release.core';
import { DnsZoneReconciliationService } from './dns-zone-reconciliation.service';

const GONE_STATUSES: ReadonlySet<ClusterStatus> = new Set([
  ClusterStatus.DELETED,
  ClusterStatus.LOST,
]);

interface ClusterInZone {
  cluster: ClusterEntity;
  gone: boolean;
  assignment: ClusterDnsZoneEntity | null;
  wildcard: WildcardView | null;
  selection: RecordSelection;
}

interface ZoneSurvey {
  zone: DnsZoneEntity;
  error: string | null;
  clusters: ClusterInZone[];
}

export function isGoneCluster(cluster: ClusterEntity): boolean {
  return GONE_STATUSES.has(cluster.status) || !!cluster.deletedAt;
}

/**
 * Withdraws what Flui published in DNS for clusters: each one's wildcard, the
 * records labelled with its id, and the records its endpoints wrote. For a
 * cluster already gone only what is still provably its own is reported.
 */
@Injectable()
export class ClusterDnsReleaseService {
  private readonly logger = new Logger(ClusterDnsReleaseService.name);

  constructor(
    @InjectRepository(DnsZoneEntity)
    private readonly zones: Repository<DnsZoneEntity>,
    @InjectRepository(ClusterDnsZoneEntity)
    private readonly assignments: Repository<ClusterDnsZoneEntity>,
    @InjectRepository(AppEndpointEntity)
    private readonly endpoints: Repository<AppEndpointEntity>,
    private readonly dnsProviders: DnsProviderFactory,
    private readonly zoneReconciliation: DnsZoneReconciliationService,
  ) {}

  async plan(
    clusters: ClusterEntity[],
    opts: { zoneId?: string } = {},
  ): Promise<ClusterDnsPlan[]> {
    const plans = new Map<string, ClusterDnsPlan>(
      clusters.map((c) => [
        c.id,
        {
          clusterId: c.id,
          clusterName: c.name,
          clusterType: c.clusterType,
          status: c.status,
          gone: isGoneCluster(c),
          zones: [],
        },
      ]),
    );
    for (const survey of await this.survey(clusters, opts.zoneId)) {
      const zoneName = survey.zone.zoneName;
      for (const entry of survey.clusters) {
        const zone: ZoneDnsPlan = {
          zoneName,
          assigned: !!entry.assignment,
          wildcard: entry.wildcard,
          withdraw: groupRecords(entry.selection.withdraw, zoneName),
          kept: entry.selection.kept.map((k) => ({
            fqdn: recordFqdn(k.name, zoneName),
            type: k.type,
            values: k.values,
            reason: 'points_elsewhere' as const,
          })),
          error: survey.error,
        };
        plans.get(entry.cluster.id).zones.push(zone);
      }
    }
    return [...plans.values()];
  }

  async release(
    clusters: ClusterEntity[],
    opts: { zoneId?: string } = {},
  ): Promise<DnsReleaseOutcome> {
    const outcome: DnsReleaseOutcome = { withdrawn: [], failed: [], kept: [] };
    for (const survey of await this.survey(clusters, opts.zoneId)) {
      if (survey.error) {
        outcome.failed.push({
          fqdn: survey.zone.zoneName,
          type: null,
          error: survey.error,
        });
        continue;
      }
      for (const entry of survey.clusters) {
        await this.withdrawWildcard(survey.zone, entry, outcome);
        await this.withdrawRecords(survey.zone, entry, outcome);
      }
    }
    if (outcome.withdrawn.length || outcome.failed.length) {
      this.logger.log(
        `[dns-release] withdrew ${outcome.withdrawn.length} record(s), ${outcome.failed.length} failed, ${outcome.kept.length} left pointing elsewhere`,
      );
    }
    return outcome;
  }

  private async withdrawWildcard(
    zone: DnsZoneEntity,
    entry: ClusterInZone,
    outcome: DnsReleaseOutcome,
  ): Promise<void> {
    const { assignment, wildcard } = entry;
    if (!assignment || !wildcard) return;
    if (wildcard.status === 'foreign') {
      outcome.kept.push({
        fqdn: wildcard.fqdn,
        type: DnsRecordType.A,
        values: splitValues(wildcard.actualValue),
        reason: 'points_elsewhere',
      });
      return;
    }
    if (wildcard.status !== 'published') return;
    try {
      const after = await this.zoneReconciliation.retractClusterWildcardRecord(
        assignment,
        zone,
      );
      if (after.status === 'absent') {
        outcome.withdrawn.push({
          fqdn: wildcard.fqdn,
          type: DnsRecordType.A,
          values: splitValues(wildcard.actualValue),
        });
      } else if (after.status === 'unknown') {
        outcome.failed.push({
          fqdn: wildcard.fqdn,
          type: DnsRecordType.A,
          error: `could not read ${zone.zoneName}`,
        });
      }
    } catch (err) {
      outcome.failed.push({
        fqdn: wildcard.fqdn,
        type: DnsRecordType.A,
        error: describeError(err),
      });
    }
  }

  private async withdrawRecords(
    zone: DnsZoneEntity,
    entry: ClusterInZone,
    outcome: DnsReleaseOutcome,
  ): Promise<void> {
    const { selection } = entry;
    for (const kept of selection.kept) {
      outcome.kept.push({
        fqdn: recordFqdn(kept.name, zone.zoneName),
        type: kept.type,
        values: kept.values,
        reason: 'points_elsewhere',
      });
    }
    if (selection.withdraw.length === 0) return;

    const provider = this.dnsProviders.getDnsProviderOrFail(zone.dnsProvider);
    const deleted: DnsRecordInfo[] = [];
    const failedNames = new Set<string>();
    for (const record of selection.withdraw) {
      try {
        await provider.deleteRecord(zone.providerZoneId, record.recordId);
        deleted.push(record);
      } catch (err) {
        failedNames.add(`${record.name}|${record.type}`);
        outcome.failed.push({
          fqdn: recordFqdn(record.name, zone.zoneName),
          type: record.type,
          error: describeError(err),
        });
      }
    }
    outcome.withdrawn.push(...groupRecords(deleted, zone.zoneName));

    const names = new Map(deleted.map((r) => [`${r.name}|${r.type}`, r]));
    for (const r of names.values()) {
      await this.zoneReconciliation.fanOutDeleteToReplicas(
        zone,
        r.name,
        r.type,
      );
    }

    const cleared = selection.claimed
      .filter((c) => !failedNames.has(`${c.name}|${c.type}`))
      .map((c) => c.endpointId);
    if (cleared.length) {
      await this.endpoints.update(
        { id: In(cleared) },
        { dnsRecordId: null, dnsRecordValue: null },
      );
    }
  }

  private async survey(
    clusters: ClusterEntity[],
    zoneId?: string,
  ): Promise<ZoneSurvey[]> {
    if (clusters.length === 0) return [];
    const ids = clusters.map((c) => c.id);
    const zones = await this.zones.find(
      zoneId ? { where: { id: zoneId } } : {},
    );
    const assignments = await this.assignments.find({
      where: { clusterId: In(ids) },
      relations: ['dnsZone', 'cluster'],
    });
    const endpoints = await this.endpoints.find({
      where: { clusterId: In(ids), dnsRecordId: Not('') },
      relations: ['clusterDnsZone'],
    });

    const surveys: ZoneSurvey[] = [];
    for (const zone of zones) {
      let records: DnsRecordInfo[] = [];
      let error: string | null = null;
      try {
        records = await this.dnsProviders
          .getDnsProviderOrFail(zone.dnsProvider)
          .listRecords(zone.providerZoneId);
      } catch (err) {
        error = describeError(err);
      }

      const inZone: ClusterInZone[] = [];
      for (const cluster of clusters) {
        const entry = await this.clusterInZone(
          cluster,
          zone,
          records,
          error,
          assignments.find(
            (a) => a.clusterId === cluster.id && a.dnsZoneId === zone.id,
          ) ?? null,
          endpoints.filter(
            (e) =>
              e.clusterId === cluster.id &&
              !!e.dnsRecordId &&
              e.clusterDnsZone?.dnsZoneId === zone.id,
          ),
        );
        if (entry) inZone.push(entry);
      }
      if (inZone.length) surveys.push({ zone, error, clusters: inZone });
    }
    return surveys;
  }

  private async clusterInZone(
    cluster: ClusterEntity,
    zone: DnsZoneEntity,
    records: DnsRecordInfo[],
    error: string | null,
    assignment: ClusterDnsZoneEntity | null,
    endpoints: AppEndpointEntity[],
  ): Promise<ClusterInZone | null> {
    const gone = isGoneCluster(cluster);
    const claims = endpoints.map(
      (e): EndpointRecordClaim => ({
        endpointId: e.id,
        name: resolveRecordName(e.fqdn, zone.zoneName),
        type: e.dnsRecordType ?? DnsRecordType.A,
        value: e.dnsRecordValue ?? null,
      }),
    );
    const selection = selectClusterRecords({
      clusterId: cluster.id,
      clusterName: cluster.name,
      records,
      claims,
      own: ownAddresses(cluster),
    });
    let wildcard: WildcardView | null = null;
    if (assignment && !error) {
      const state = await this.zoneReconciliation.inspectClusterWildcard(
        assignment,
        zone,
        records,
      );
      wildcard = {
        fqdn: state.fqdn,
        status: state.status,
        actualValue: state.actualValue,
      };
    }

    if (gone) {
      selection.kept = [];
      if (wildcard?.status !== 'published') wildcard = null;
      if (!wildcard && selection.withdraw.length === 0) return null;
      return { cluster, gone, assignment, wildcard, selection };
    }
    if (
      !assignment &&
      !error &&
      selection.withdraw.length === 0 &&
      selection.kept.length === 0
    ) {
      return null;
    }
    if (!assignment && error && claims.length === 0) return null;
    return { cluster, gone, assignment, wildcard, selection };
  }
}

function splitValues(value: string | null): string[] {
  return value ? value.split(', ') : [];
}
