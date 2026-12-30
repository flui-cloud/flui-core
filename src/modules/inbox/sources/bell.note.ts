import type { ScalingBell } from '../../infrastructure/scaling/services/scaling-bell.core';
import {
  INBOX_KIND,
  INBOX_STATE,
  InboxNote,
  InboxRing,
  InboxTone,
} from '../inbox.core';

/** News that something in Flui has of its own: it opens, and later it may close. */
export interface BellNews {
  /** The same for the opening and the closing of one thing. */
  id: string;
  kind: 'fired' | 'resolved';
  title: string;
  severity: string;
  summary: string | null;
  startsAt: Date;
  applicationId?: string | null;
  applicationSlug?: string | null;
  clusterId?: string | null;
  /** While it is open; what is over is never a problem. */
  rings?: InboxRing;
  foldKey?: string | null;
  /** The kind of alert it is, as a person turns kinds on and off. */
  about?: string | null;
  link?: string;
  linkLabel?: string;
  /** Installation-wide permissions, any of which lets it be read; empty means administrators only. */
  needs?: string[] | null;
  /** Somebody has to answer it before then. */
  waitsUntil?: Date;
  /** Nothing is expected of anybody: it is told and that is all. */
  notice?: boolean;
}

const TONE: Record<string, InboxTone> = {
  critical: 'error',
  warning: 'warning',
};

export function bellNote(news: BellNews): Omit<InboxNote, 'recipientUserId'> {
  const open = news.kind === 'fired';
  const slug = news.applicationSlug;
  const where = slug && !news.title.includes(slug) ? `${slug}: ` : '';
  const link =
    news.link ??
    (news.applicationId ? `/apps/applications/${news.applicationId}` : null);
  let state: InboxNote['state'] = open
    ? INBOX_STATE.ATTENTION
    : INBOX_STATE.DONE;
  if (news.notice) state = INBOX_STATE.INFO;
  if (news.waitsUntil) state = open ? INBOX_STATE.WAITING : INBOX_STATE.CLOSED;
  let tone: InboxTone = open ? (TONE[news.severity] ?? 'info') : 'success';
  if ((news.notice || news.waitsUntil) && !open) tone = 'info';
  return {
    topicKey: `alert:${news.id}`.slice(0, 200),
    kind: news.notice ? INBOX_KIND.NOTICE : INBOX_KIND.ALERT,
    state,
    round: news.startsAt,
    tone,
    openUntil: news.waitsUntil ?? null,
    quiet: !!news.waitsUntil && !open,
    onlyIfThere: !!news.waitsUntil && !open,
    title:
      news.notice || news.waitsUntil
        ? news.title
        : `${open ? '' : 'Recovered: '}${where}${news.title}`,
    body: news.summary,
    link,
    linkLabel: link
      ? (news.linkLabel ??
        (news.applicationId && !news.link ? 'View application' : 'Open'))
      : null,
    applicationId: news.applicationId ?? null,
    clusterId: news.clusterId ?? null,
    rings: open ? news.rings : undefined,
    foldKey: news.foldKey ?? null,
    about: news.about ?? null,
    needs: news.needs ?? null,
  };
}

export function scalingNote(
  bell: ScalingBell,
  at: Date,
): Omit<InboxNote, 'recipientUserId'> {
  const open = bell.tab === 'now' ? 'Open Now' : 'Open History';
  return {
    topicKey: `scaling:${bell.id}`,
    kind: INBOX_KIND.SCALING,
    state: INBOX_STATE.INFO,
    round: at,
    tone: bell.tone,
    rings: bell.tone === 'error' ? 'problem' : undefined,
    title: bell.title,
    body: bell.body,
    link: `/scaling/${bell.groupId}/${bell.tab}`,
    linkLabel: bell.retry ? 'Open Now to try again' : open,
    clusterId: bell.clusterId,
    needs: [],
  };
}
