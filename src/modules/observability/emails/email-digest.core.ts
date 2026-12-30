import {
  NOTICE_TONES,
  NoticeMail,
  TURN_OFF_EMAILS,
  dashboardAsset,
  dashboardLogo,
  formatUtc,
  installationLabel,
  noticeMailHtml,
} from '../../mail/utils/notice-mail.layout';
import type { AlertEventEntity } from '../entities/alert-event.entity';
import { alertInWords } from '../utils/alert-words';
import { EMAIL_TOPICS, EMAIL_TOPIC_LABEL, EmailTopic } from './email-topics';

export interface DigestAlert {
  topic: EmailTopic;
  event: Pick<
    AlertEventEntity,
    | 'alertname'
    | 'annotations'
    | 'applicationSlug'
    | 'nodeInstance'
    | 'severity'
    | 'startsAt'
    | 'status'
  >;
}

interface DigestLine {
  topic: EmailTopic;
  headline: string;
  times: number;
  open: boolean;
  last: Date;
}

const LINES_SHOWN = 20;

/** The same trouble in the same place is one line, however often it came back. */
export function digestLines(alerts: DigestAlert[]): DigestLine[] {
  const lines = new Map<string, DigestLine>();
  const oldestFirst = [...alerts].sort(
    (a, b) => a.event.startsAt.getTime() - b.event.startsAt.getTime(),
  );
  for (const { topic, event } of oldestFirst) {
    const where = event.applicationSlug ?? event.nodeInstance;
    const { headline } = alertInWords(event);
    const key = [topic, event.alertname, where ?? headline].join('|');
    const known = lines.get(key);
    lines.set(key, {
      topic,
      headline:
        event.applicationSlug && !headline.includes(event.applicationSlug)
          ? `${event.applicationSlug}: ${headline}`
          : headline,
      times: (known?.times ?? 0) + 1,
      open: !!known?.open || event.status === 'firing',
      last: event.startsAt,
    });
  }
  return [...lines.values()].sort(
    (a, b) =>
      EMAIL_TOPICS.indexOf(a.topic) - EMAIL_TOPICS.indexOf(b.topic) ||
      Number(b.open) - Number(a.open) ||
      b.last.getTime() - a.last.getTime(),
  );
}

export function renderDigestMail(
  alerts: DigestAlert[],
  dashboardUrl: string | null,
): { subject: string; text: string; html: string } {
  const lines = digestLines(alerts);
  const open = lines.filter((line) => line.open).length;
  const shown = lines.slice(0, LINES_SHOWN);
  const more = lines.length - shown.length;
  const installation = installationLabel(dashboardUrl);
  const link = dashboardAsset('/inbox', dashboardUrl);
  const headline = `${alerts.length} ${alerts.length === 1 ? 'alert' : 'alerts'} since your last daily email`;
  const topics = new Set(lines.map((line) => line.topic));
  const content: NoticeMail = {
    tone: open
      ? { ...NOTICE_TONES.warning, label: `${open} still open` }
      : { ...NOTICE_TONES.resolved, label: 'All over' },
    installation,
    logoUrl: dashboardLogo(dashboardUrl),
    headline,
    description: '',
    rows: [
      ...shown.map((line): [string, string] => [
        EMAIL_TOPIC_LABEL[line.topic],
        describe(line),
      ]),
      ...(more > 0
        ? [['', `${more} more in your Inbox`] as [string, string]]
        : []),
    ],
    block: null,
    button: link ? { label: 'Open the Inbox', link } : null,
    closing: null,
    why: 'You are receiving this because you chose one email a day.',
    choose: dashboardAsset(
      topics.size === 1
        ? `/account/notifications?about=${lines[0].topic}`
        : '/account/notifications',
      dashboardUrl,
    ),
  };
  const prefix = installation ? `[${installation}] ` : '';
  return {
    subject: `${prefix}Today: ${headline}`,
    text: textOf(content),
    html: noticeMailHtml(content),
  };
}

function describe({ headline, times, open, last }: DigestLine): string {
  return [
    headline,
    ...(times > 1 ? [`${times} times`] : []),
    `last ${formatUtc(last)}`,
    open ? 'still open' : 'over',
  ].join(' · ');
}

function textOf(c: NoticeMail): string {
  const lines = [c.headline, ''];
  for (const [topic, line] of c.rows) {
    lines.push(topic ? `${topic}: ${line}` : line);
  }
  if (c.button) lines.push('', `${c.button.label}: ${c.button.link}`);
  lines.push('', '--', c.why);
  if (c.choose) lines.push(`${TURN_OFF_EMAILS}: ${c.choose}`);
  return lines.join('\n');
}
