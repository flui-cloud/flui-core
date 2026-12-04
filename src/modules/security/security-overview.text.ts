import { ExposureItem, SecurityState } from './exposure.core';
import {
  NodeHygiene,
  SecurityOverview,
  plural,
  utcMinute,
  verb,
} from './security-overview.core';

export const STATE_LABEL: Record<SecurityState, string> = {
  ok: 'OK',
  attention: 'Attention',
  act: 'Action needed',
  'not-set-up': 'Not set up',
};

export const FIX_LABEL: Record<ExposureItem['fix'], string> = {
  'platform-update': 'fixed by Flui',
  flui: 'Flui is preparing a fixed build',
  upstream: 'waiting for a fixed build upstream',
  none: 'no fix published yet',
};

function exposureLine(item: ExposureItem): string {
  const findings = [
    item.exploited ? `${item.exploited} exploited` : '',
    item.critical ? `${item.critical} critical` : '',
  ]
    .filter(Boolean)
    .join(', ');
  const fix =
    item.fix === 'platform-update'
      ? `${FIX_LABEL[item.fix]} ${item.fixVersion}`
      : FIX_LABEL[item.fix];
  return `  ${item.component} (${item.group}) ${item.image} · ${item.clusters.join(', ')} · ${findings} · ${fix}`;
}

function rebootNote(n: NodeHygiene): string {
  if (!n.rebootRequired) return '';
  if (!n.rebootAt) return 'waits for a reboot, no maintenance window';
  const when = `reboots in the window of ${utcMinute(n.rebootAt)}`;
  return n.rebootOverdue
    ? `${when}, waiting since ${n.rebootPendingSince?.slice(0, 10)}`
    : when;
}

function nodeLine(n: NodeHygiene, releaseK3s: string): string {
  const notes = [
    n.securityUpdates === false ? 'security updates off' : '',
    n.securityUpdates === null ? 'not reported yet' : '',
    rebootNote(n),
    n.k3sBehind ? `K3s ${n.k3s}, release ${releaseK3s}` : '',
  ].filter(Boolean);
  return `  ${n.cluster}/${n.node} · ${notes.join(' · ')}`;
}

function signInLines(o: SecurityOverview): string[] {
  const signIns = o.access?.signIns;
  if (!signIns) return [];
  const lines: string[] = [];
  const { withoutCertificate, newAddresses, failedAttempts } = signIns;
  if (withoutCertificate.length) {
    lines.push(
      '',
      `Sign-ins without a Flui certificate, last 7 days (${withoutCertificate.length})`,
      ...withoutCertificate.map(
        (s) =>
          `  ${utcMinute(s.at)} · ${s.user} on ${s.cluster}/${s.node} from ${s.address}${s.open ? ' · alert open' : ''}`,
      ),
    );
  }
  if (newAddresses.length) {
    lines.push(
      '',
      `Addresses nobody marked as known (${newAddresses.length})`,
      ...newAddresses.map(
        (a) =>
          `  ${a.address} · ${a.user} on ${a.cluster}/${a.node} · first ${utcMinute(a.firstSeenAt)}, last ${utcMinute(a.lastSeenAt)} · ${a.id}`,
      ),
    );
  }
  if (failedAttempts.length) {
    lines.push(
      '',
      `Failed sign-ins piling up (${failedAttempts.length})`,
      ...failedAttempts.map(
        (f) => `  ${f.cluster}/${f.node} since ${utcMinute(f.since)}`,
      ),
    );
  }
  return lines;
}

/** The overview as plain text, the same words on every surface; absent blocks stay absent. */
export function overviewText(o: SecurityOverview): string {
  const head = [`Security: ${STATE_LABEL[o.state]}`, `Flui ${o.release}`];
  if (o.clusters !== undefined) head.push(plural(o.clusters, 'cluster'));
  if (o.nodes !== undefined) head.push(plural(o.nodes, 'node'));
  head.push(`checked ${o.checkedAt}`);
  const blocks: Array<
    [string, { state: SecurityState; reason: string } | undefined]
  > = [
    ['Exposure', o.exposure],
    ['Access', o.access],
    ['Nodes', o.nodeHygiene],
    ['Runtime', o.runtime],
  ];
  const lines = [head.join(' · ')];
  for (const [name, b] of blocks) {
    if (b)
      lines.push(
        `${name.padEnd(10)} ${STATE_LABEL[b.state].padEnd(14)} ${b.reason}`,
      );
  }
  if (o.exposure) {
    const shown = o.exposure.items.filter((i) => i.open || i.exploited > 0);
    if (shown.length) {
      lines.push('', `Exposure (${shown.length})`, ...shown.map(exposureLine));
    }
    const rest = o.exposure.items.length - shown.length;
    if (rest > 0) {
      lines.push(
        `  ${plural(rest, 'more image')} with critical findings ${verb(rest, 'waits', 'wait')} upstream or for a published fix`,
      );
    }
  }
  lines.push(...signInLines(o));
  const grants = o.access?.grantedPermanently ?? [];
  if (grants.length) {
    lines.push(
      '',
      `Granted permanently (${grants.length})`,
      ...grants.map((g) => `  ${g.sentence} · since ${g.since.slice(0, 10)}`),
    );
  }
  const nodes = (o.nodeHygiene?.items ?? []).filter(
    (n) => n.securityUpdates !== true || n.rebootRequired || n.k3sBehind,
  );
  if (o.nodeHygiene && nodes.length) {
    const releaseK3s = o.nodeHygiene.releaseK3s;
    lines.push('', 'Nodes', ...nodes.map((n) => nodeLine(n, releaseK3s)));
  }
  return lines.join('\n');
}
