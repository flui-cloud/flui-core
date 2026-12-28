import { InboxItemEntity } from '../inbox/entities/inbox-item.entity';

export type PushSubject = 'request' | 'attention' | 'news' | 'test';

/**
 * All that leaves the installation: what sort of thing it is and which item to
 * open. No name, title or text, so a notice that arrives late, or on a phone
 * someone else holds, says nothing about anybody's work.
 */
export interface PushMessage {
  v: 1;
  about: PushSubject;
  id: string | null;
}

export interface PlannedPush {
  message: PushMessage;
  ttlSeconds: number;
  urgent: boolean;
}

const DAY_S = 24 * 3600;
/** What was written down long after it happened is for the Inbox, not for a phone. */
const TOO_LATE_MS = 3_600_000;

export function pushFor(
  item: Pick<
    InboxItemEntity,
    | 'id'
    | 'state'
    | 'openUntil'
    | 'changedAt'
    | 'readAt'
    | 'archivedAt'
    | 'removedAt'
  >,
  now = new Date(),
): PlannedPush | null {
  if (item.readAt || item.archivedAt || item.removedAt) return null;
  if (now.getTime() - item.changedAt.getTime() > TOO_LATE_MS) return null;
  if (item.state === 'running') return null;
  const message = (about: PushSubject): PushMessage => ({
    v: 1,
    about,
    id: item.id,
  });
  if (item.state === 'waiting') {
    const left = item.openUntil
      ? Math.floor((item.openUntil.getTime() - now.getTime()) / 1000)
      : DAY_S;
    if (left <= 0) return null;
    return {
      message: message('request'),
      ttlSeconds: Math.min(left, DAY_S),
      urgent: true,
    };
  }
  const wrong = item.state === 'attention' || item.state === 'failed';
  return {
    message: message(wrong ? 'attention' : 'news'),
    ttlSeconds: DAY_S,
    urgent: false,
  };
}
