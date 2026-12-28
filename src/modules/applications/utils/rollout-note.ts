import { INBOX_KIND, INBOX_STATE, InboxNote } from '../../inbox/inbox.core';

const WHAT: Record<string, string> = {
  restart: 'restart',
  scale: 'change of copies',
};

/** Shorter than this and the person was still looking at the page. */
const WATCHED_MS = 30_000;

/** How a change made directly on an application ended: to whoever made it, and a failure also to its owner. */
export function rolloutNotes(
  app: { id: string; name: string; userId?: string | null },
  by: string | undefined,
  operation: string,
  startedAt: Date,
  error: string | null,
  now: Date = new Date(),
): InboxNote[] {
  const people = new Set(error ? [by, app.userId] : [by]);
  const what = WHAT[operation] ?? 'change of settings';
  return [...people]
    .filter((id): id is string => !!id)
    .map((recipientUserId) => ({
      recipientUserId,
      topicKey: `rollout:${app.id}:${operation}`,
      kind: INBOX_KIND.OPERATION,
      state: error ? INBOX_STATE.FAILED : INBOX_STATE.DONE,
      tone: error ? 'error' : 'success',
      round: startedAt,
      title: `${app.name}: ${what} ${error ? 'failed' : 'finished'}`,
      body: error,
      link: `/apps/applications/${app.id}`,
      linkLabel: 'View application',
      applicationId: app.id,
      quiet: !error && now.getTime() - startedAt.getTime() < WATCHED_MS,
    }));
}
