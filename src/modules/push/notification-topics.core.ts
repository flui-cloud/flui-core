import type { InboxItemEntity } from '../inbox/entities/inbox-item.entity';
import type { InboxRing } from '../inbox/inbox.core';
import {
  EMAIL_TOPICS,
  EMAIL_TOPIC_LABEL,
  EmailTopic,
} from '../observability/emails/email-topics';

/** What a person can turn on or off for their devices, in the order it is shown. */
export const NOTIFICATION_TOPICS = [
  'questions',
  'finished-work',
  ...EMAIL_TOPICS,
] as const;
export type NotificationTopic = (typeof NOTIFICATION_TOPICS)[number];

export const TOPIC_IN_WORDS: Record<
  NotificationTopic,
  { label: string; hint: string }
> = {
  questions: {
    label: 'Questions waiting for you',
    hint: 'An agent needs your yes',
  },
  'finished-work': {
    label: 'Finished work',
    hint: 'What you started is done, and warnings',
  },
  applications: {
    label: EMAIL_TOPIC_LABEL.applications,
    hint: 'One stopped or slowed down',
  },
  backups: {
    label: EMAIL_TOPIC_LABEL.backups,
    hint: 'One failed or was missed',
  },
  servers: {
    label: EMAIL_TOPIC_LABEL.servers,
    hint: 'One is down or almost full',
  },
  certificates: {
    label: EMAIL_TOPIC_LABEL.certificates,
    hint: 'One is about to expire',
  },
  'sign-ins': {
    label: EMAIL_TOPIC_LABEL['sign-ins'],
    hint: 'Somebody opened a server in an unusual way',
  },
  'sign-in-attempts': {
    label: EMAIL_TOPIC_LABEL['sign-in-attempts'],
    hint: 'Somebody tried and did not get in',
  },
  'security-fixes': {
    label: EMAIL_TOPIC_LABEL['security-fixes'],
    hint: 'A release that closes a hole',
  },
  installation: {
    label: EMAIL_TOPIC_LABEL.installation,
    hint: 'Traffic, the image registry and Flui itself',
  },
  'weekly-report': {
    label: EMAIL_TOPIC_LABEL['weekly-report'],
    hint: 'Where the installation stands',
  },
};

/**
 * Nothing about these is ever critical. Until a person decides, they reach the
 * devices that hear everything.
 */
export const QUIET_TOPICS: ReadonlySet<NotificationTopic> = new Set([
  'finished-work',
  'sign-in-attempts',
  'weekly-report',
]);

export const isEmailTopic = (topic: NotificationTopic): topic is EmailTopic =>
  (EMAIL_TOPICS as readonly string[]).includes(topic);

export function notificationTopicOf(
  item: Pick<InboxItemEntity, 'about' | 'applicationId'>,
  ring: InboxRing,
): NotificationTopic {
  if (ring === 'answer') return 'questions';
  const about = item.about as NotificationTopic | null;
  if (about && NOTIFICATION_TOPICS.includes(about)) return about;
  if (ring !== 'problem') return 'finished-work';
  return item.applicationId ? 'applications' : 'installation';
}
