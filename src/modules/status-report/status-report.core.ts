/**
 * The installation's state in one document, without any application's data:
 * versions, clusters and their nodes, alerts by rule, access, the SSH CA. It is
 * what a person reads each week and what a pilot centre receives, so its shape
 * is public and versioned.
 */
export const STATUS_REPORT_FORMAT = 'flui.status/v1';

export interface ClusterStatusLine {
  id: string;
  name: string;
  status: string;
  nodes: number;
  nodesWaitingReboot: number;
  nodesUpdatesOff: number;
  securityUpdates: 'on' | 'off';
  maintenanceWindow: boolean;
}

export interface StatusReport {
  format: typeof STATUS_REPORT_FORMAT;
  generatedAt: string;
  installation: {
    version: string;
    availableVersion: string | null;
    updateAvailable: boolean;
  };
  clusters: ClusterStatusLine[];
  alerts: {
    firing: number;
    bySeverity: Record<string, number>;
    byRule: Array<{ alertname: string; count: number }>;
  };
  access: {
    pendingRequests: number;
    temporaryGrants: number;
  };
  sshCa: {
    rotation: string | null;
  };
  /** Added in place: a centre reading an older report finds the block absent. */
  vulnerabilities?: VulnerabilityLine;
  certificates?: CertificateLine;
  backups?: BackupLine;
}

/**
 * Running images only, counted the way the security page counts them:
 * `exploited` is findings known to be exploited in the wild, and
 * `criticalWithFix` critical findings an update would remove.
 */
export interface VulnerabilityLine {
  state: string;
  findingsAt: string | null;
  exploited: number;
  criticalWithFix: number;
  notAssessed: number;
}

export interface CertificateLine {
  endingWithin14Days: number;
  endingWithin3Days: number;
  notIssued: number;
}

export interface BackupLine {
  platform: {
    configured: boolean;
    lastSuccessAt: string | null;
    fresh: boolean;
  };
  failedLast24h: number;
}

export interface StatusReportInputs {
  now: Date;
  version: string;
  availableVersion: string | null;
  clusters: Array<
    Omit<ClusterStatusLine, 'nodesWaitingReboot' | 'nodesUpdatesOff'>
  >;
  waitingReboot: Record<string, number>;
  updatesOff: Record<string, number>;
  firing: Array<{ alertname: string; severity: string }>;
  pendingRequests: number;
  temporaryGrants: number;
  rotationPhase: string | null;
  vulnerabilities?: VulnerabilityLine | null;
  certificates?: CertificateLine | null;
  backups?: BackupLine | null;
}

export function buildStatusReport(inputs: StatusReportInputs): StatusReport {
  const bySeverity: Record<string, number> = {};
  const byRuleMap = new Map<string, number>();
  for (const a of inputs.firing) {
    bySeverity[a.severity] = (bySeverity[a.severity] ?? 0) + 1;
    byRuleMap.set(a.alertname, (byRuleMap.get(a.alertname) ?? 0) + 1);
  }
  return {
    format: STATUS_REPORT_FORMAT,
    generatedAt: inputs.now.toISOString(),
    installation: {
      version: inputs.version,
      availableVersion: inputs.availableVersion,
      updateAvailable: !!inputs.availableVersion,
    },
    clusters: inputs.clusters
      .map((c) => ({
        ...c,
        nodesWaitingReboot: inputs.waitingReboot[c.id] ?? 0,
        nodesUpdatesOff: inputs.updatesOff[c.id] ?? 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    alerts: {
      firing: inputs.firing.length,
      bySeverity,
      byRule: [...byRuleMap.entries()]
        .map(([alertname, count]) => ({ alertname, count }))
        .sort(
          (a, b) => b.count - a.count || a.alertname.localeCompare(b.alertname),
        ),
    },
    access: {
      pendingRequests: inputs.pendingRequests,
      temporaryGrants: inputs.temporaryGrants,
    },
    sshCa: { rotation: inputs.rotationPhase },
    ...(inputs.vulnerabilities
      ? { vulnerabilities: inputs.vulnerabilities }
      : {}),
    ...(inputs.certificates ? { certificates: inputs.certificates } : {}),
    ...(inputs.backups ? { backups: inputs.backups } : {}),
  };
}

/** The report as a few lines a person reads in a mail. */
export function reportText(report: StatusReport): string {
  const available = report.installation.availableVersion;
  const upgrade = available ? `, ${available} available` : ', up to date';
  const rules = report.alerts.byRule
    .map((r) => `${r.alertname} ×${r.count}`)
    .join(', ');
  const firing = rules ? `: ${rules}` : '';
  const lines = [
    `Flui ${report.installation.version}${upgrade}.`,
    `${report.alerts.firing} alert(s) firing${firing}.`,
  ];
  for (const c of report.clusters) {
    const parts = [`${c.nodes} node(s)`];
    if (c.nodesWaitingReboot)
      parts.push(`${c.nodesWaitingReboot} waiting for a reboot`);
    if (c.securityUpdates === 'off') parts.push('security updates off');
    else if (c.nodesUpdatesOff)
      parts.push(`${c.nodesUpdatesOff} not installing updates`);
    if (!c.maintenanceWindow) parts.push('no maintenance window');
    lines.push(`Cluster ${c.name} (${c.status}): ${parts.join(', ')}.`);
  }
  if (report.access.pendingRequests) {
    lines.push(
      `${report.access.pendingRequests} request(s) for data access wait for an answer.`,
    );
  }
  if (report.access.temporaryGrants) {
    lines.push(`${report.access.temporaryGrants} temporary grant(s) in force.`);
  }
  if (report.sshCa.rotation)
    lines.push(`SSH CA rotation: ${report.sshCa.rotation}.`);
  const v = report.vulnerabilities;
  if (v && (v.exploited || v.criticalWithFix)) {
    lines.push(
      `Running images: ${v.exploited} finding(s) known to be exploited, ${v.criticalWithFix} critical with a fix available.`,
    );
  }
  const c = report.certificates;
  if (c && (c.endingWithin14Days || c.notIssued)) {
    lines.push(
      `Certificates: ${c.endingWithin14Days} ending within 14 days (${c.endingWithin3Days} within 3), ${c.notIssued} not issued.`,
    );
  }
  const b = report.backups;
  if (b && !b.platform.configured) {
    lines.push('No platform backup is configured.');
  } else if (b && !b.platform.fresh) {
    lines.push(
      `The last platform backup (${b.platform.lastSuccessAt ?? 'never'}) is older than its schedule promises.`,
    );
  }
  if (b?.failedLast24h) {
    lines.push(`${b.failedLast24h} backup(s) failed in the last 24 hours.`);
  }
  return lines.join('\n');
}
