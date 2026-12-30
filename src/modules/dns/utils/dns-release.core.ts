import {
  DnsRecordInfo,
  DnsRecordType,
} from '../../providers/interfaces/dns-provider.interface';
import { clusterIngressValues } from './ingress-addresses.core';

export interface DnsRecordView {
  fqdn: string;
  type: string;
  values: string[];
}

export type KeptRecordReason = 'points_elsewhere';

export interface KeptDnsRecord extends DnsRecordView {
  reason: KeptRecordReason;
}

export interface WildcardView {
  fqdn: string | null;
  status: 'published' | 'absent' | 'foreign' | 'unknown' | 'unavailable';
  actualValue: string | null;
}

export interface ZoneDnsPlan {
  zoneName: string;
  assigned: boolean;
  wildcard: WildcardView | null;
  withdraw: DnsRecordView[];
  kept: KeptDnsRecord[];
  error: string | null;
}

export interface ClusterDnsPlan {
  clusterId: string;
  clusterName: string;
  clusterType: string;
  status: string;
  gone: boolean;
  zones: ZoneDnsPlan[];
}

export interface DnsReleaseFailure {
  fqdn: string;
  type: string | null;
  error: string;
}

export interface DnsReleaseOutcome {
  withdrawn: DnsRecordView[];
  failed: DnsReleaseFailure[];
  kept: KeptDnsRecord[];
}

export interface EndpointRecordClaim {
  endpointId: string;
  name: string;
  type: DnsRecordType;
  value: string | null;
}

export interface RecordSelection {
  withdraw: DnsRecordInfo[];
  claimed: EndpointRecordClaim[];
  kept: Array<{ name: string; type: DnsRecordType; values: string[] }>;
}

const ADDRESS_TYPES = new Set<string>([DnsRecordType.A, DnsRecordType.AAAA]);

export function ownAddresses(cluster: {
  masterIpAddress?: string | null;
  metadata?: Record<string, unknown> | null;
  nodes?: Array<{ ipAddress?: string | null }> | null;
}): Set<string> {
  return new Set(
    [
      ...clusterIngressValues(cluster),
      cluster.masterIpAddress,
      ...(cluster.nodes ?? []).map((n) => n.ipAddress),
    ].filter((v): v is string => !!v),
  );
}

export function isLabelledFor(record: DnsRecordInfo, clusterId: string) {
  const labels = record.labels ?? {};
  return (
    labels['managed-by'] === 'flui-cloud' &&
    labels['flui-cluster-id'] === clusterId
  );
}

/** The records of a cluster: those that say it made them, and those that lead to it. */
export function recordsOf(
  cluster: { id: string } & Parameters<typeof ownAddresses>[0],
): (record: DnsRecordInfo) => boolean {
  const own = ownAddresses(cluster);
  return (r) => isLabelledFor(r, cluster.id) || own.has(r.value);
}

export function recordFqdn(name: string, zoneName: string): string {
  return name === '@' ? zoneName : `${name}.${zoneName}`;
}

/**
 * The wildcard is left to `retractClusterWildcardRecord`, which decides by
 * value. A record an endpoint claims is taken only while it still answers for
 * this cluster: a name somebody pointed elsewhere since is theirs now.
 */
export function selectClusterRecords(args: {
  clusterId: string;
  clusterName: string;
  records: DnsRecordInfo[];
  claims: EndpointRecordClaim[];
  own: ReadonlySet<string>;
}): RecordSelection {
  const wildcardName = `*.${args.clusterName}`;
  const chosen = new Map<string, DnsRecordInfo>(
    args.records
      .filter(
        (r) => r.name !== wildcardName && isLabelledFor(r, args.clusterId),
      )
      .map((r) => [r.recordId, r]),
  );

  const claimed: EndpointRecordClaim[] = [];
  const kept: RecordSelection['kept'] = [];
  for (const claims of claimsByName(args.claims, wildcardName)) {
    const { name, type } = claims[0];
    const matches = args.records.filter(
      (r) => r.name === name && r.type === type,
    );
    if (matches.length === 0) continue;
    const labelled = matches.every((m) => chosen.has(m.recordId));
    if (labelled || answersFor(matches, claims, args.own)) {
      for (const m of matches) chosen.set(m.recordId, m);
      claimed.push(...claims);
    } else {
      kept.push({ name, type, values: matches.map((m) => m.value) });
    }
  }

  return { withdraw: [...chosen.values()], claimed, kept };
}

function claimsByName(
  claims: EndpointRecordClaim[],
  wildcardName: string,
): EndpointRecordClaim[][] {
  const byName = new Map<string, EndpointRecordClaim[]>();
  for (const claim of claims) {
    if (claim.name === wildcardName) continue;
    const key = `${claim.name}|${claim.type}`;
    byName.set(key, [...(byName.get(key) ?? []), claim]);
  }
  return [...byName.values()];
}

function answersFor(
  matches: DnsRecordInfo[],
  claims: EndpointRecordClaim[],
  own: ReadonlySet<string>,
): boolean {
  if (ADDRESS_TYPES.has(claims[0].type)) {
    return matches.every((m) => own.has(m.value));
  }
  return matches.every((m) => claims.some((c) => c.value === m.value));
}

export function groupRecords(
  records: DnsRecordInfo[],
  zoneName: string,
): DnsRecordView[] {
  const groups = new Map<string, DnsRecordView>();
  for (const r of records) {
    const key = `${r.name}|${r.type}`;
    const group = groups.get(key) ?? {
      fqdn: recordFqdn(r.name, zoneName),
      type: r.type,
      values: [],
    };
    group.values.push(r.value);
    groups.set(key, group);
  }
  return [...groups.values()];
}
