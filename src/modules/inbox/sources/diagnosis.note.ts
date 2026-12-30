import { INBOX_KIND, INBOX_STATE, InboxNote, InboxTone } from '../inbox.core';

/** The last diagnosis of one kind on one application, for one person. */
export interface LastDiagnosis {
  id: string;
  recipientUserId: string;
  applicationId: string;
  applicationName: string;
  category: string;
  severity: string;
  title: string;
  explanation: string;
  createdAt: Date;
  resolvedAt: Date | null;
}

const TONE: Record<string, InboxTone> = {
  critical: 'error',
  warning: 'warning',
};

/** One item per kind of problem: an application that crashes all night says so once. */
export function diagnosisNote(d: LastDiagnosis): InboxNote {
  const over = !!d.resolvedAt;
  return {
    recipientUserId: d.recipientUserId,
    topicKey: `crash:${d.applicationId}:${d.category}`,
    kind: INBOX_KIND.ALERT,
    state: over ? INBOX_STATE.DONE : INBOX_STATE.ATTENTION,
    tone: over ? 'success' : (TONE[d.severity] ?? 'info'),
    round: d.createdAt,
    at: d.createdAt,
    title: `${d.applicationName}: ${d.title}${over ? ' (over)' : ''}`,
    body: over ? null : d.explanation,
    link: `/apps/applications/${d.applicationId}/problems`,
    linkLabel: 'See the problem',
    applicationId: d.applicationId,
    quietIfSame: true,
  };
}
