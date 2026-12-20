import chalk from 'chalk';
import { listClusters } from '../cluster-listing';
import { ClusterZoneAssignment, DnsClient } from '../dns-client';
import { RebuildJournal } from './rebuild-record';

export interface ZoneMove {
  zoneName: string;
  dnsZoneId: string;
  assignment: Pick<
    ClusterZoneAssignment,
    'wildcardCertificate' | 'certificateProvider' | 'acmeEmail'
  >;
}

/** The domains the lost cluster served that the new one does not serve yet. */
export function zonesToMove(
  lost: ClusterZoneAssignment[],
  current: ClusterZoneAssignment[],
): ZoneMove[] {
  const served = new Set(current.map((a) => a.dnsZoneId));
  return lost
    .filter((a) => !served.has(a.dnsZoneId))
    .map((a) => ({
      zoneName: a.dnsZone.zoneName,
      dnsZoneId: a.dnsZoneId,
      assignment: {
        wildcardCertificate: a.wildcardCertificate,
        certificateProvider: a.certificateProvider,
        acmeEmail: a.acmeEmail,
      },
    }));
}

/**
 * Gives the new control cluster the domains the lost one served, after
 * showing which ones: it moves real traffic. Notes the step when every domain
 * is served, including when there was none to move.
 */
export async function rebuildZones(opts: {
  lostClusterId: string;
  journal: RebuildJournal;
  confirm: (question: string) => Promise<boolean>;
  log: (line: string) => void;
  dns?: DnsClient;
}): Promise<void> {
  const dns = opts.dns ?? DnsClient.fromConfig();
  const { clusters } = await listClusters();
  const target = clusters.find(
    (c) =>
      (c.clusterType === 'control' || c.clusterType === 'observability') &&
      c.id !== opts.lostClusterId,
  );
  if (!target) {
    throw new Error(
      'The new control cluster is not on record yet; wait a minute and run `flui env rebuild` again.',
    );
  }
  const [lost, current] = await Promise.all([
    dns.listAssignments(opts.lostClusterId).catch(() => []),
    dns.listAssignments(target.id),
  ]);
  const moves = zonesToMove(lost, current);
  if (moves.length === 0) {
    opts.log('   No domain to move.');
    opts.journal.note('zones', { clusterId: target.id, zones: '' });
    return;
  }
  opts.log(`   These domains move to ${chalk.bold(target.name)}:`);
  for (const m of moves) opts.log(`     ${m.zoneName}`);
  if (
    !(await opts.confirm(
      '   Their addresses will point at the new cluster. Go on?',
    ))
  ) {
    return;
  }
  for (const m of moves) {
    await dns.assignZone(target.id, {
      dnsZoneId: m.dnsZoneId,
      wildcardCertificate: m.assignment.wildcardCertificate,
      certificateProvider: m.assignment.certificateProvider,
      acmeEmail: m.assignment.acmeEmail,
    });
    opts.log(`   ${chalk.green('✔')} ${m.zoneName}`);
  }
  opts.journal.note('zones', {
    clusterId: target.id,
    zones: moves.map((m) => m.zoneName).join(','),
  });
}
