import { formatBytes } from './format-bytes';
import type {
  InstallationReleasePlan,
  InstallationReleaseResult,
} from '../../../src/modules/installation-release/installation-release.types';
import type {
  BucketKeptReason,
  DestinationReleasePlan,
  DestinationReleaseResult,
} from '../../../src/modules/backups/utils/destination-release.util';
import type {
  ClusterDnsPlan,
  DnsRecordView,
  ZoneDnsPlan,
} from '../../../src/modules/dns/utils/dns-release.core';

const KEPT_BUCKET: Record<BucketKeptReason, string> = {
  not_created_by_flui: 'the bucket was there before Flui used it',
  holds_other_data: 'something else is stored in it',
  used_by_another_destination: 'another destination still uses it',
  unreadable: 'Flui could not read it',
  delete_failed: 'the provider refused to delete it',
};

const POINTS_ELSEWHERE = 'points elsewhere now, left as it is';

export function keptBucketReason(reason: BucketKeptReason | null): string {
  return reason ? KEPT_BUCKET[reason] : 'it is kept';
}

export function plural(n: number, word: string): string {
  const suffix = n === 1 ? '' : 's';
  return `${n} ${word}${suffix}`;
}

function recordLine(r: DnsRecordView): string {
  return `${r.fqdn}  ${r.type}  ${r.values.join(', ')}`;
}

function clusterLabel(c: ClusterDnsPlan, controlId: string | null): string {
  if (c.clusterId === controlId)
    return `${c.clusterName} (this control cluster)`;
  if (c.gone) return `${c.clusterName} (already deleted)`;
  return c.clusterName;
}

function zonePlanLines(zone: ZoneDnsPlan): string[] {
  if (zone.error) {
    return [`    ${zone.zoneName}: could not be read (${zone.error})`];
  }
  const wildcard = zone.wildcard?.fqdn ? zone.wildcard : null;
  const withdraw = zone.withdraw.map(recordLine);
  const kept = zone.kept.map((k) => `${k.fqdn} ${POINTS_ELSEWHERE}`);
  if (wildcard?.status === 'published') {
    withdraw.unshift(
      recordLine({
        fqdn: wildcard.fqdn,
        type: 'A',
        values: wildcard.actualValue?.split(', ') ?? [],
      }),
    );
  }
  if (wildcard?.status === 'foreign') {
    kept.unshift(`${wildcard.fqdn} ${POINTS_ELSEWHERE}`);
  }
  if (withdraw.length === 0 && kept.length === 0) return [];
  return [
    `    ${zone.zoneName}`,
    ...withdraw.map((l) => `      withdraw  ${l}`),
    ...kept.map((l) => `      keep      ${l}`),
  ];
}

function dnsPlanLines(plan: InstallationReleasePlan): string[] {
  const lines: string[] = [];
  const controlId = plan.controlCluster?.id ?? null;
  for (const cluster of plan.clusters) {
    const zoneLines = cluster.zones.flatMap(zonePlanLines);
    if (zoneLines.length === 0) continue;
    lines.push(`  ${clusterLabel(cluster, controlId)}`, ...zoneLines);
  }
  return lines;
}

function policiesLine(policies: number): string {
  const uses =
    policies === 1 ? '1 backup policy uses' : `${policies} backup policies use`;
  return `    ${uses} it: one that writes here first is removed`;
}

function storageLine(d: DestinationReleasePlan): string | null {
  if (d.error) return `    the storage could not be read: ${d.error}`;
  if (d.objects === null) return null;
  return `    ${plural(d.objects, 'file')}, ${formatBytes(d.bytes ?? 0)} in the folder`;
}

export function renderDestinationPlan(d: DestinationReleasePlan): string[] {
  const folder = d.pathPrefix ? `, folder ${d.pathPrefix}` : '';
  const heading = `  ${d.name}  (bucket ${d.bucket}${folder})`;
  if (d.refusal) {
    return [heading, '    connected by you: left as it is whatever you choose'];
  }
  const own =
    d.platformBackups > 0
      ? `, ${d.platformBackups} of them backups of this installation itself`
      : '';
  const storage = storageLine(d);
  return [
    heading,
    `    ${plural(d.backups, 'backup')}${own}`,
    ...(d.policies > 0 ? [policiesLine(d.policies)] : []),
    ...(storage ? [storage] : []),
    d.bucketGoes
      ? '    the bucket goes too once the folder is empty'
      : `    the bucket stays: ${keptBucketReason(d.bucketKeptBecause)}`,
  ];
}

export function renderReleasePlan(plan: InstallationReleasePlan): string[] {
  const dns = dnsPlanLines(plan);
  const destinations = plan.destinations.flatMap(renderDestinationPlan);
  return [
    'Before the servers go, Flui releases what this installation published outside them.',
    '',
    'DNS records (always withdrawn)',
    ...(dns.length ? dns : ['  none to withdraw']),
    '',
    'Backups in destinations (deleted only if you choose to)',
    ...(destinations.length ? destinations : ['  none']),
  ];
}

export function renderDestinationResult(d: DestinationReleaseResult): string {
  if (d.error) return `  ${d.name}: not deleted (${d.error})`;
  if (d.bucketAlreadyGone) {
    return `  ${d.name}: bucket ${d.bucket} was already gone, nothing left to delete`;
  }
  const bucket = d.bucketDeleted
    ? `bucket ${d.bucket} deleted`
    : `bucket ${d.bucket} kept: ${keptBucketReason(d.bucketKeptBecause)}`;
  return `  ${d.name}: ${plural(d.objectsDeleted, 'file')} deleted, ${bucket}`;
}

export function renderReleaseResult(
  result: InstallationReleaseResult,
): string[] {
  const { dns, backups } = result;
  const lines = [
    `DNS: ${plural(dns.withdrawn.length, 'record')} withdrawn`,
    ...dns.failed.map((f) => {
      const name = f.type ? `${f.fqdn} ${f.type}` : f.fqdn;
      return `  could not withdraw ${name}: ${f.error}`;
    }),
    ...dns.kept.map((k) => `  left ${k.fqdn}: it points elsewhere now`),
  ];
  if (!backups.deleted) return [...lines, 'Backups: kept, as asked'];
  return [
    ...lines,
    'Backups:',
    ...backups.destinations.map(renderDestinationResult),
    ...backups.kept.map(
      (k) => `  ${k.name}: left as it is (bucket ${k.bucket})`,
    ),
  ];
}
