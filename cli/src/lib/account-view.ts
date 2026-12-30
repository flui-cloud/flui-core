import type {
  AccountOverview,
  EmailChoices,
  EmailHow,
  NotificationChoice,
  NotificationTopics,
  SignedInBrowser,
} from './account-client';
import { tableOf, when } from './alert-history';

const yesNo = (on: boolean): string => (on ? 'on' : 'off');

export function overviewLines(view: AccountOverview): string[] {
  const p = view.profile;
  const s = view.security;
  const name =
    p.displayName ??
    ([p.firstName, p.lastName].filter(Boolean).join(' ') || '-');
  const lines = [
    `Name          ${name}`,
    `First / last  ${p.firstName ?? '-'} / ${p.lastName ?? '-'}`,
    `Email         ${p.email ?? '-'}${p.email && !p.emailVerified ? ' (not verified)' : ''}`,
    `Username      ${p.userName}`,
    '',
    `Password      ${s.password ? 'set' : 'none (you sign in with a linked account)'}`,
    `Authenticator ${yesNo(s.totp)}`,
  ];
  lines.push(`Passkeys      ${s.passkeys.length ? '' : 'none'}`.trimEnd());
  for (const k of s.passkeys) lines.push(`  ${k.id}  ${k.name || '(unnamed)'}`);
  if (s.securityKeys.length) {
    lines.push('Security keys');
    for (const k of s.securityKeys) {
      lines.push(`  ${k.id}  ${k.name || '(unnamed)'}`);
    }
  }
  lines.push(`Linked        ${s.links.length ? '' : 'none'}`.trimEnd());
  for (const l of s.links) {
    lines.push(
      `  ${l.provider} (${l.externalUserName || l.externalUserId})  ${l.idpId} ${l.externalUserId}`,
    );
  }
  if (view.limits.guest) {
    lines.push(
      '',
      'During the trial the sign-in you entered with stays linked.',
    );
  }
  return lines;
}

/** Why a security change is refused here, and where it is made instead. */
export function securityInDashboard(what: string): string {
  return (
    `Changes to ${what} are made on the Account page of the dashboard, signed in as yourself. ` +
    'The CLI signs in with an API key, which can read your account and change your name, but not how it signs in.'
  );
}

export function browserTable(browsers: SignedInBrowser[]): string {
  return tableOf(
    ['ID', 'BROWSER', 'SIGNED IN (UTC)', 'LAST USED (UTC)', 'NOTIFICATIONS'],
    browsers.map((b) => [
      b.id,
      b.device,
      when(b.createdAt),
      when(b.lastSeenAt),
      b.notifications ? 'on' : 'off',
    ]),
  );
}

export function choiceTable(choices: NotificationChoice[]): string {
  return tableOf(
    ['ABOUT', 'NAME', 'TELLS YOU'],
    choices.map((c) => [c.about, c.name, c.level]),
  );
}

export function emailTable({
  available,
  warnings,
  topics,
}: EmailChoices): string {
  const table = tableOf(
    ['TOPIC', 'ABOUT', 'EMAIL'],
    topics.map((t) => [
      t.topic,
      t.label,
      emailed(t.how ?? (t.on ? 'now' : 'never'), t.onlyWarnings && !warnings),
    ]),
  );
  return available
    ? table
    : `${table}\n\nThis installation has no email set up, so none is sent.`;
}

const EMAILED: Record<EmailHow, string> = {
  now: 'on',
  daily: 'once a day',
  never: 'off',
};

function emailed(how: EmailHow, unheard: boolean): string {
  return how !== 'never' && unheard
    ? `${EMAILED[how]}, but warnings are not emailed`
    : EMAILED[how];
}

const SOLVED: Record<NotificationTopics['solved'], string> = {
  email: 'by email',
  inbox: 'only in the Inbox',
  same: 'the same way as the problem',
};

export function topicTable(told: NotificationTopics): string {
  const table = tableOf(
    ['TOPIC', 'ABOUT', 'DEVICES', 'EMAIL'],
    told.topics.map((t) => [
      t.topic,
      t.label,
      yesNo(t.devices),
      t.byEmail
        ? emailed(t.byEmail, t.onlyWarnings && !told.emailWarnings)
        : '-',
    ]),
  );
  const lines = [table, '', `When it is solved: ${SOLVED[told.solved]}`];
  if (!told.emailAvailable) {
    lines.push('This installation has no email set up, so none is sent.');
  }
  return lines.join('\n');
}
