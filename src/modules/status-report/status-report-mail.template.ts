import { emailsPath } from '../observability/emails/email-topics';
import {
  NOTICE_TONES,
  NoticeMail,
  NoticeTone,
  TURN_OFF_EMAILS,
  dashboardAsset,
  dashboardLogo,
  formatUtc,
  installationLabel,
  noticeMailHtml,
} from '../mail/utils/notice-mail.layout';
import { ruleInWords } from '../observability/utils/alert-words';
import { ClusterStatusLine, StatusReport } from './status-report.core';

export interface RenderedStatusReportMail {
  subject: string;
  text: string;
  html: string;
}

const TONES = {
  attention: { ...NOTICE_TONES.critical, label: 'Needs attention' },
  look: { ...NOTICE_TONES.warning, label: 'Worth a look' },
  clear: { ...NOTICE_TONES.resolved, label: 'All clear' },
} satisfies Record<string, NoticeTone>;

const HEADLINES: Record<keyof typeof TONES, string> = {
  attention: 'Some things need your attention',
  look: 'A few things are worth a look',
  clear: 'Everything is in order',
};

const RULES_SHOWN = 4;

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

interface Findings {
  attention: string[];
  look: string[];
}

/** What a reader should act on, the urgent first; the rows below carry the rest. */
function findingsOf(report: StatusReport): Findings {
  const attention: string[] = [];
  const look: string[] = [];
  const critical = report.alerts.bySeverity.critical ?? 0;
  if (critical)
    attention.push(
      `${count(critical, 'critical alert', 'critical alerts')} firing`,
    );
  const others = report.alerts.firing - critical;
  if (others) look.push(`${count(others, 'alert', 'alerts')} firing`);

  const b = report.backups;
  if (b?.failedLast24h)
    attention.push(
      `${count(b.failedLast24h, 'backup', 'backups')} failed in the last 24 hours`,
    );
  if (b && !b.platform.configured)
    attention.push('No platform backup is configured');
  else if (b && !b.platform.fresh)
    attention.push('The platform backup is later than its schedule');

  const v = report.vulnerabilities;
  if (v?.exploited)
    attention.push(
      `${count(v.exploited, 'finding', 'findings')} in running images known to be exploited`,
    );
  if (v?.criticalWithFix)
    look.push(
      `${count(v.criticalWithFix, 'critical finding', 'critical findings')} in running images with a fix available`,
    );

  const c = report.certificates;
  if (c?.endingWithin3Days)
    attention.push(
      `${count(c.endingWithin3Days, 'certificate', 'certificates')} ending within 3 days`,
    );
  else if (c?.endingWithin14Days)
    look.push(
      `${count(c.endingWithin14Days, 'certificate', 'certificates')} ending within 14 days`,
    );
  if (c?.notIssued)
    look.push(
      `${count(c.notIssued, 'certificate', 'certificates')} not issued`,
    );

  const reboot = report.clusters.reduce(
    (n, cl) => n + cl.nodesWaitingReboot,
    0,
  );
  if (reboot)
    look.push(`${count(reboot, 'node', 'nodes')} waiting for a reboot`);
  if (report.clusters.some((cl) => cl.securityUpdates === 'off'))
    look.push('Security updates are off on a cluster');
  if (report.access.pendingRequests)
    look.push(
      `${count(report.access.pendingRequests, 'request', 'requests')} for data access waiting for an answer`,
    );
  return { attention, look };
}

function clusterLine(c: ClusterStatusLine): string {
  const parts = [c.name, c.status, count(c.nodes, 'node', 'nodes')];
  if (c.nodesWaitingReboot)
    parts.push(`${c.nodesWaitingReboot} waiting for a reboot`);
  if (c.securityUpdates === 'off') parts.push('security updates off');
  else if (c.nodesUpdatesOff)
    parts.push(`${c.nodesUpdatesOff} not installing updates`);
  parts.push(
    c.maintenanceWindow ? 'maintenance window set' : 'no maintenance window',
  );
  return parts.join(' · ');
}

function alertsLine(report: StatusReport): string {
  const { firing, byRule } = report.alerts;
  if (!firing) return 'None firing';
  const shown = byRule
    .slice(0, RULES_SHOWN)
    .map((r) => `${ruleInWords(r.alertname)} ×${r.count}`);
  const rest = byRule.length - shown.length;
  const more = rest > 0 ? `, ${count(rest, 'other rule', 'other rules')}` : '';
  return `${firing} firing: ${shown.join(', ')}${more}`;
}

function rowsOf(report: StatusReport): [string, string][] {
  const { version, availableVersion } = report.installation;
  const rows: [string, string][] = [
    [
      'Version',
      availableVersion
        ? `${version} · ${availableVersion} available`
        : `${version} · up to date`,
    ],
    ['Alerts', alertsLine(report)],
    ...report.clusters.map((c): [string, string] => [
      'Cluster',
      clusterLine(c),
    ]),
  ];
  const v = report.vulnerabilities;
  if (v)
    rows.push([
      'Running images',
      `${v.exploited} known to be exploited · ${v.criticalWithFix} critical with a fix`,
    ]);
  const c = report.certificates;
  if (c)
    rows.push([
      'Certificates',
      c.endingWithin14Days || c.notIssued
        ? `${c.endingWithin14Days} ending within 14 days (${c.endingWithin3Days} within 3) · ${c.notIssued} not issued`
        : 'All valid for 14 days or more',
    ]);
  const b = report.backups;
  if (b) {
    const last = b.platform.lastSuccessAt
      ? `last success ${formatUtc(new Date(b.platform.lastSuccessAt))}`
      : 'never succeeded';
    const platform = b.platform.configured
      ? `Platform ${last}`
      : 'Platform not configured';
    rows.push([
      'Backups',
      `${platform} · ${b.failedLast24h} failed in the last 24 hours`,
    ]);
  }
  const { pendingRequests, temporaryGrants } = report.access;
  if (pendingRequests || temporaryGrants)
    rows.push([
      'Access',
      `${pendingRequests} waiting for an answer · ${temporaryGrants} temporary in force`,
    ]);
  if (report.sshCa.rotation)
    rows.push(['SSH CA', `Rotation ${report.sshCa.rotation}`]);
  return rows;
}

function textOf(c: NoticeMail): string {
  const lines = [c.headline];
  if (c.description) lines.push('', c.description);
  lines.push('', ...c.rows.map(([k, v]) => `${k.padEnd(15)} ${v}`));
  if (c.button) lines.push('', `${c.button.label}: ${c.button.link}`);
  if (c.block) lines.push('', `${c.block.label}: ${c.block.value}`);
  lines.push('', '--', c.why);
  if (c.choose) lines.push(`${TURN_OFF_EMAILS}: ${c.choose}`);
  return lines.join('\n');
}

function standingOf(report: StatusReport): {
  state: keyof typeof TONES;
  listed: string[];
} {
  const { attention, look } = findingsOf(report);
  let state: keyof typeof TONES = 'clear';
  if (attention.length) state = 'attention';
  else if (look.length) state = 'look';
  return { state, listed: [...attention, ...look] };
}

const SEVERITIES: Record<keyof typeof TONES, string> = {
  attention: 'critical',
  look: 'warning',
  clear: 'info',
};

/** The same report as one line of the Inbox. */
export function statusReportNews(report: StatusReport): {
  title: string;
  summary: string | null;
  severity: string;
} {
  const { state, listed } = standingOf(report);
  return {
    title: `This week: ${HEADLINES[state].toLowerCase()}`,
    summary: listed.join(' · ') || null,
    severity: SEVERITIES[state],
  };
}

/** The weekly report in the card every notice of the installation uses. */
export function renderStatusReportMail(
  report: StatusReport,
  context: { dashboardUrl?: string | null },
): RenderedStatusReportMail {
  const { state, listed } = standingOf(report);
  const installation = installationLabel(context.dashboardUrl);
  const link = dashboardAsset('/', context.dashboardUrl);
  const content: NoticeMail = {
    tone: TONES[state],
    installation,
    logoUrl: dashboardLogo(context.dashboardUrl),
    headline: HEADLINES[state],
    description: listed.length
      ? listed.map((line) => `• ${line}`).join('\n')
      : 'Nothing in this week’s report needs you.',
    rows: rowsOf(report),
    block: {
      label: 'The same report from the command line',
      value: 'flui env report',
    },
    button: link ? { label: 'Open the dashboard', link } : null,
    closing: null,
    why: 'You are receiving this because you are an administrator of this installation.',
    choose: dashboardAsset(emailsPath('weekly-report'), context.dashboardUrl),
  };
  const prefix = installation ? `[${installation}] ` : '';
  return {
    subject: `${prefix}Your Flui installation this week`,
    text: textOf(content),
    html: noticeMailHtml(content),
  };
}
