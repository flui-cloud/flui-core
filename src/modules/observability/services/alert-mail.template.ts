import { AlertEventEntity } from '../entities/alert-event.entity';
import { LOGIN_ATTEMPTS_ALERT } from '../../security/node-access/node-access.core';
import { splitReason } from '../utils/alert-words';
import {
  NOTICE_TONES as TONES,
  NoticeTone as Tone,
  TURN_OFF_EMAILS as TURN_OFF,
  dashboardAsset,
  dashboardLogo,
  formatUtc as formatTime,
  installationLabel,
  noticeMailHtml,
} from '../../mail/utils/notice-mail.layout';

export type AlertMailKind = 'fired' | 'resolved';

export type AlertMailAudience = 'owner' | 'admin' | 'destination';

export interface AlertMailContext {
  /** The dashboard this installation serves, when it is known. */
  dashboardUrl?: string | null;
  clusterName?: string | null;
  audience: AlertMailAudience;
  /** Where these emails are turned off, on that dashboard. */
  choosePath?: string;
}

export interface RenderedAlertMail {
  subject: string;
  text: string;
  html: string;
}

interface AlertMailContent {
  resolved: boolean;
  tone: Tone;
  installation: string | null;
  logoUrl: string | null;
  headline: string;
  description: string;
  rows: [string, string][];
  action: string | null;
  link: string | null;
  closing: string | null;
  why: string;
  choose: string | null;
}

const SUBJECT_HEADLINE_MAX = 90;

/** Told, with nothing wrong: the page of the problems would say so. */
const ONLY_NEWS = new Set(['FluiAppTrafficPeak', 'FluiTrafficSurge']);

const CLUSTER_TAB_BY_KIND: Record<string, string> = {
  volume: 'storage',
  certificate: 'dns',
};

const QUARTER_MS = 15 * 60_000;

/** The time it was about: an email is often opened a day later. */
function around({ startsAt, endsAt }: AlertEventEntity): string {
  if (!startsAt) return '';
  const from = new Date(startsAt.getTime() - QUARTER_MS).toISOString();
  const to = new Date(
    (endsAt ?? startsAt).getTime() + QUARTER_MS,
  ).toISOString();
  return `?from=${from}&to=${to}`;
}

/** The dashboard page that answers "what is this about", by what the alert is about. */
export function alertDashboardPath(event: AlertEventEntity): string {
  if (event.applicationId) {
    const tab = ONLY_NEWS.has(event.alertname) ? 'monitoring' : 'problems';
    return `/apps/applications/${event.applicationId}/${tab}`;
  }
  if (event.fluiKind === 'backup') return '/management/backup/overview';
  if (event.fluiKind === 'registry') return '/management/registry';
  if (event.fluiKind === 'security') return '/management/security';
  const scalingGroup = event.labels?.scaling_group_id;
  if (event.fluiKind === 'scaling' && scalingGroup) {
    return `/scaling/${scalingGroup}/now`;
  }
  if (event.clusterId && event.fluiKind === 'node' && event.nodeInstance) {
    const server = encodeURIComponent(event.nodeInstance);
    if (event.alertname === LOGIN_ATTEMPTS_ALERT) {
      return `/logs/sign-ins/${event.clusterId}/${server}${around(event)}`;
    }
    return `/monitor/servers/${event.clusterId}/${server}/problems`;
  }
  if (event.clusterId) {
    const tab = ONLY_NEWS.has(event.alertname)
      ? 'overview'
      : (CLUSTER_TAB_BY_KIND[event.fluiKind ?? ''] ?? 'problems');
    return `/cluster/${event.clusterId}/${tab}`;
  }
  return '/';
}

export function alertDashboardLink(
  event: AlertEventEntity,
  dashboardUrl?: string | null,
): string | null {
  return dashboardAsset(alertDashboardPath(event), dashboardUrl);
}

function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  return [days && `${days}d`, hours && `${hours}h`, rest && `${rest}m`]
    .filter(Boolean)
    .join(' ');
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
}

function toneOf(resolved: boolean, severity: string | null | undefined): Tone {
  if (resolved) return TONES.resolved;
  const known = TONES[(severity ?? '').toLowerCase()];
  return known ?? { ...TONES.info, label: severity || 'Alert' };
}

function why(audience: AlertMailAudience, event: AlertEventEntity): string {
  if (audience === 'owner') {
    const what = event.applicationSlug ?? 'the application it is about';
    return `You are receiving this because you own ${what}.`;
  }
  if (audience === 'destination') {
    return 'You are receiving this because this address is an alert destination of this installation.';
  }
  return 'You are receiving this because you are an administrator of this installation.';
}

function detailRows(
  resolved: boolean,
  event: AlertEventEntity,
  installation: string | null,
  clusterName: string | null | undefined,
): [string, string][] {
  const optional: [string, string | null | undefined][] = [
    ['Installation', installation],
    ['Cluster', clusterName],
    ['Application', event.applicationSlug],
    ['Node', event.nodeInstance],
    ['Backup policy', event.labels?.policy],
    ['Scaling group', event.labels?.scaling_group],
    ['Alert', event.alertname],
    ['Severity', event.severity || 'unknown'],
    ['Since', event.startsAt ? formatTime(event.startsAt) : null],
  ];
  if (resolved && event.endsAt) {
    optional.push(['Recovered', formatTime(event.endsAt)]);
    if (event.startsAt) {
      const lasted = event.endsAt.getTime() - event.startsAt.getTime();
      optional.push(['Lasted', formatDuration(lasted)]);
    }
  }
  return optional.filter((row): row is [string, string] => Boolean(row[1]));
}

function content(
  kind: AlertMailKind,
  event: AlertEventEntity,
  context: AlertMailContext,
): AlertMailContent {
  const resolved = kind === 'resolved';
  const fallback = [
    event.alertname,
    event.applicationSlug ?? event.nodeInstance,
  ]
    .filter(Boolean)
    .join(' on ');
  const [headline, reason] = splitReason(
    event.annotations?.summary ?? fallback,
  );
  const description = [reason, event.annotations?.description]
    .filter((part): part is string => Boolean(part) && part !== headline)
    .join('\n\n');
  const installation = installationLabel(context.dashboardUrl);

  return {
    resolved,
    tone: toneOf(resolved, event.severity),
    installation,
    logoUrl: dashboardLogo(context.dashboardUrl),
    headline,
    description,
    rows: detailRows(resolved, event, installation, context.clusterName),
    action: resolved ? null : (event.annotations?.action ?? null),
    link: alertDashboardLink(event, context.dashboardUrl),
    closing: resolved
      ? null
      : 'You will get one more message when it recovers.',
    why: why(context.audience, event),
    choose: context.choosePath
      ? dashboardAsset(context.choosePath, context.dashboardUrl)
      : null,
  };
}

function subjectOf(c: AlertMailContent): string {
  const prefix = c.installation ? `[${c.installation}] ` : '';
  return `${prefix}${c.tone.label}: ${clip(c.headline, SUBJECT_HEADLINE_MAX)}`;
}

function textOf(c: AlertMailContent): string {
  const lines = [c.resolved ? `Recovered: ${c.headline}` : c.headline];
  if (c.description) lines.push('', c.description);
  lines.push('', ...c.rows.map(([k, v]) => `${k.padEnd(14)}${v}`));
  if (c.action) lines.push('', 'To fix it:', `  ${c.action}`);
  if (c.link) lines.push('', `Open in the dashboard: ${c.link}`);
  if (c.closing) lines.push('', c.closing);
  lines.push('', '--', c.why);
  if (c.choose) lines.push(`${TURN_OFF}: ${c.choose}`);
  return lines.join('\n');
}

export function renderAlertMail(
  kind: AlertMailKind,
  event: AlertEventEntity,
  context: AlertMailContext,
): RenderedAlertMail {
  const c = content(kind, event, context);
  return { subject: subjectOf(c), text: textOf(c), html: htmlOf(c) };
}

function htmlOf(c: AlertMailContent): string {
  return noticeMailHtml({
    ...c,
    block: c.action ? { label: 'To fix it', value: c.action } : null,
    button: c.link ? { label: 'Open in the dashboard', link: c.link } : null,
  });
}
