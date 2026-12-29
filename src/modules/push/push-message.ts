import { InboxItemEntity } from '../inbox/entities/inbox-item.entity';
import { InboxRing, ringOf } from '../inbox/inbox.core';

export type PushSubject = 'request' | 'attention' | 'news' | 'many' | 'test';

/**
 * All that leaves the installation, sealed for one browser: what sort of thing
 * it is, which item to open and, unless the person hides it, the title. Never
 * the text below it, where errors quote what they were given.
 */
export interface PushMessage {
  v: 1;
  about: PushSubject;
  id: string | null;
  title?: string;
}

export interface PlannedPush {
  message: PushMessage;
  ring: InboxRing;
  ttlSeconds: number;
  urgent: boolean;
}

const DAY_S = 24 * 3600;
const TITLE_SHOWN = 120;
/** What was written down long after it happened is for the Inbox, not for a phone. */
const TOO_LATE_MS = 3_600_000;

export function pushFor(
  item: Pick<
    InboxItemEntity,
    | 'id'
    | 'state'
    | 'tone'
    | 'title'
    | 'rings'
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
  const ring = ringOf({ ...item, rings: item.rings ?? undefined });
  if (ring === 'none') return null;
  const message = (about: PushSubject): PushMessage => ({
    v: 1,
    about,
    id: item.id,
    title: shortened(item.title),
  });
  if (item.state === 'waiting') {
    const left = item.openUntil
      ? Math.floor((item.openUntil.getTime() - now.getTime()) / 1000)
      : DAY_S;
    if (left <= 0) return null;
    return {
      message: message('request'),
      ring,
      ttlSeconds: Math.min(left, DAY_S),
      urgent: true,
    };
  }
  return {
    message: message(ABOUT[ring]),
    ring,
    ttlSeconds: DAY_S,
    urgent: ring === 'answer',
  };
}

const ABOUT: Record<Exclude<InboxRing, 'none'>, PushSubject> = {
  answer: 'request',
  problem: 'attention',
  minor: 'news',
};

/** In place of one more, when several things go wrong together. */
export const MANY: PlannedPush = {
  message: { v: 1, about: 'many', id: null },
  ring: 'problem',
  ttlSeconds: DAY_S,
  urgent: false,
};

function shortened(title: string): string {
  return title.length > TITLE_SHOWN
    ? `${title.slice(0, TITLE_SHOWN - 1).trimEnd()}…`
    : title;
}
