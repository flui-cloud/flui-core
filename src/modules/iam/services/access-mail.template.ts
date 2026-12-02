import {
  NOTICE_TONES,
  NoticeMail,
  NoticeTone,
  dashboardAsset,
  dashboardLogo,
  formatUtc,
  installationLabel,
  noticeMailHtml,
} from '../../mail/utils/notice-mail.layout';
import { AccessRequestEntity } from '../entities/access-request.entity';
import { IamRoleBindingEntity } from '../entities/iam-role-binding.entity';

export interface RenderedAccessMail {
  subject: string;
  text: string;
  html: string;
}

export type GrantMailKind = 'granted' | 'expiring' | 'expired';

const TEMPORARY_ACCESS_PATH = '/management/access/temporary';

const REQUEST_TONE: NoticeTone = {
  ...NOTICE_TONES.warning,
  label: 'Access request',
};

const GRANT_TONES: Record<GrantMailKind, NoticeTone> = {
  granted: { ...NOTICE_TONES.info, label: 'Temporary access' },
  expiring: { ...NOTICE_TONES.warning, label: 'Ending soon' },
  expired: { ...NOTICE_TONES.resolved, label: 'Ended' },
};

/** `45 min`, `2 h`, `1 h 30 min`: a length the way it was asked. */
export function lengthOf(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${rest} min`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** The page where one request is answered, with that request picked out. */
export function requestAnswerLink(
  requestId: string,
  dashboardUrl?: string | null,
): string | null {
  return dashboardAsset(
    `${TEMPORARY_ACCESS_PATH}?request=${encodeURIComponent(requestId)}`,
    dashboardUrl,
  );
}

function textOf(c: NoticeMail): string {
  const lines = [c.headline];
  if (c.description) lines.push('', c.description);
  lines.push('', ...c.rows.map(([k, v]) => `${k.padEnd(14)}${v}`));
  if (c.button) lines.push('', `${c.button.label}: ${c.button.link}`);
  if (c.block)
    lines.push(
      '',
      `${c.block.label}:`,
      ...c.block.value.split('\n').map((l) => `  ${l}`),
    );
  if (c.closing) lines.push('', c.closing);
  lines.push('', '--', c.why);
  return lines.join('\n');
}

function rendered(subject: string, c: NoticeMail): RenderedAccessMail {
  const prefix = c.installation ? `[${c.installation}] ` : '';
  return {
    subject: `${prefix}${subject}`,
    text: textOf(c),
    html: noticeMailHtml(c),
  };
}

export function renderAccessRequestMail(
  request: AccessRequestEntity,
  context: { dashboardUrl?: string | null; lapsesAt: Date },
): RenderedAccessMail {
  const link = requestAnswerLink(request.id, context.dashboardUrl);
  const installation = installationLabel(context.dashboardUrl);
  const content: NoticeMail = {
    tone: REQUEST_TONE,
    installation,
    logoUrl: dashboardLogo(context.dashboardUrl),
    headline: `${request.requesterEmail} asks to reach the data of ${request.scopeLabel}`,
    description: `“${request.reason}”`,
    rows: [
      ...(installation
        ? [['Installation', installation] as [string, string]]
        : []),
      ['Asked by', request.requesterEmail],
      ['Data of', request.scopeLabel],
      ['For', lengthOf(request.durationMinutes)],
      ['Asked', formatUtc(request.createdAt)],
      ['Lapses', `${formatUtc(context.lapsesAt)} if nobody answers`],
    ],
    button: link ? { label: 'Answer the request', link } : null,
    buttonFirst: true,
    block: {
      label: link ? 'Or from a terminal' : 'Answer it from a terminal',
      value: `flui iam access approve ${request.id}\nflui iam access reject ${request.id}`,
    },
    closing:
      'An approval gives read access to exactly this, for the time asked or less, and it ends on its own.',
    why: 'You are receiving this because you are an administrator of this installation.',
  };
  return rendered(
    `Access request: ${request.requesterEmail} asks for ${request.scopeLabel}`,
    content,
  );
}

/** How far a grant reaches, in the words the access screen uses. */
export function reachOf(
  grant: Pick<IamRoleBindingEntity, 'scopeType' | 'scopeRef' | 'selector'>,
): string {
  switch (grant.scopeType) {
    case 'global':
      return 'the whole installation';
    case 'section':
      return `the ${grant.scopeRef} section`;
    case 'cluster':
      return `cluster ${grant.scopeRef}`;
    default: {
      const s = grant.selector ?? {};
      const parts = [
        s.slugs?.length ? `application ${s.slugs.join(', ')}` : null,
        s.project ? `project ${s.project}` : null,
        s.clusterName ? `cluster ${s.clusterName}` : null,
        s.tags?.length ? `tagged ${s.tags.join(', ')}` : null,
      ].filter(Boolean);
      return parts.length ? parts.join(' · ') : 'applications matching a rule';
    }
  }
}

export function renderGrantMail(
  kind: GrantMailKind,
  grant: Pick<
    IamRoleBindingEntity,
    | 'principalRef'
    | 'scopeType'
    | 'scopeRef'
    | 'selector'
    | 'expiresAt'
    | 'grantedBy'
  >,
  context: {
    dashboardUrl?: string | null;
    role: string;
    summary: string;
    subject: string;
  },
): RenderedAccessMail {
  const installation = installationLabel(context.dashboardUrl);
  const link = dashboardAsset(TEMPORARY_ACCESS_PATH, context.dashboardUrl);
  const content: NoticeMail = {
    tone: GRANT_TONES[kind],
    installation,
    logoUrl: dashboardLogo(context.dashboardUrl),
    headline: context.summary,
    description: '',
    rows: [
      ...(installation
        ? [['Installation', installation] as [string, string]]
        : []),
      ['Who', grant.principalRef],
      ['Role', context.role],
      ['Reach', reachOf(grant)],
      ...(grant.grantedBy
        ? [['Given by', grant.grantedBy] as [string, string]]
        : []),
      ...(grant.expiresAt
        ? [
            [
              kind === 'expired' ? 'Ended' : 'Ends',
              formatUtc(grant.expiresAt),
            ] as [string, string],
          ]
        : []),
    ],
    button: link ? { label: 'Open temporary access', link } : null,
    block: null,
    closing:
      kind === 'expired'
        ? null
        : 'Everything done under it is recorded, and it ends on its own.',
    why: 'You are receiving this because you run this installation, gave this access, or hold it.',
  };
  return rendered(context.subject, content);
}
