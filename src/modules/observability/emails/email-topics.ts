import {
  LOGIN_ATTEMPTS_ALERT,
  NEW_ADDRESS_ALERT,
  WITHOUT_CERTIFICATE_ALERT,
} from '../../security/node-access/node-access.core';
import type { AlertEventEntity } from '../entities/alert-event.entity';

/** What a person can stop being emailed about, in the order it is shown. */
export const EMAIL_TOPICS = [
  'applications',
  'backups',
  'servers',
  'certificates',
  'sign-ins',
  'sign-in-attempts',
  'security-fixes',
  'installation',
  'weekly-report',
] as const;
export type EmailTopic = (typeof EMAIL_TOPICS)[number];

export const EMAIL_TOPIC_LABEL: Record<EmailTopic, string> = {
  applications: 'Applications',
  backups: 'Backups',
  servers: 'Servers, disks and databases',
  certificates: 'Certificates',
  'sign-ins': 'Sign-ins to servers',
  'sign-in-attempts': 'Failed sign-ins to servers',
  'security-fixes': 'Security fixes in Flui',
  installation: 'Everything else in the installation',
  'weekly-report': 'Weekly report',
};

const TOPIC_OF_ALERT: Record<string, EmailTopic> = {
  [LOGIN_ATTEMPTS_ALERT]: 'sign-in-attempts',
  [NEW_ADDRESS_ALERT]: 'sign-ins',
  [WITHOUT_CERTIFICATE_ALERT]: 'sign-ins',
};

const TOPIC_OF_KIND: Record<string, EmailTopic> = {
  certificate: 'certificates',
  database: 'servers',
  node: 'servers',
  security: 'security-fixes',
  storage: 'servers',
  volume: 'servers',
};

export function topicOf(
  event: Pick<AlertEventEntity, 'alertname' | 'fluiKind' | 'applicationId'>,
): EmailTopic {
  const named = TOPIC_OF_ALERT[event.alertname];
  if (named) return named;
  if (event.fluiKind === 'backup') return 'backups';
  if (event.applicationId) return 'applications';
  return TOPIC_OF_KIND[event.fluiKind ?? ''] ?? 'installation';
}

/** One message each, one email a day with all of them, or nothing. */
export const EMAIL_HOW = ['now', 'daily', 'never'] as const;
export type EmailHow = (typeof EMAIL_HOW)[number];

/** Where a person turns emails off, opened on what the email was about. */
export function emailsPath(about: EmailTopic): string {
  return `/account/notifications?about=${about}`;
}

/** The same page, on an address somebody added by hand. */
export function emailAddressPath(destinationId: string): string {
  return `/account/notifications?address=${encodeURIComponent(destinationId)}`;
}
