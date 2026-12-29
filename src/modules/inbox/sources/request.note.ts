import {
  PROPOSAL_DECISION_PATH,
  PROPOSAL_STATUS,
} from '../../action-cycle/action-cycle.core';
import {
  COMMAND_STATUS,
  CommandStatus,
} from '../../action-cycle/commands/command.core';
import type { ActionProposalEntity } from '../../action-cycle/entities/action-proposal.entity';
import type { AgentCommandEntity } from '../../action-cycle/entities/agent-command.entity';
import { INBOX_KIND, INBOX_STATE, InboxNote } from '../inbox.core';

type Told = Pick<
  InboxNote,
  'state' | 'tone' | 'body' | 'quiet' | 'linkLabel' | 'rings'
>;

const UNDER_WAY: Told = {
  state: INBOX_STATE.RUNNING,
  tone: 'info',
  body: 'You allowed it. Flui is carrying it out.',
  quiet: true,
  linkLabel: 'Follow it',
};

const OUTCOME: Record<CommandStatus, (message?: string | null) => Told> = {
  [COMMAND_STATUS.AUTHORIZED]: () => UNDER_WAY,
  [COMMAND_STATUS.RUNNING]: () => UNDER_WAY,
  [COMMAND_STATUS.OBSERVING]: () => UNDER_WAY,
  [COMMAND_STATUS.SUCCEEDED]: () => ({
    state: INBOX_STATE.DONE,
    tone: 'success',
    body: 'Done, and checked.',
    linkLabel: 'See the outcome',
  }),
  [COMMAND_STATUS.FAILED]: (message) => ({
    state: INBOX_STATE.FAILED,
    tone: 'error',
    rings: 'minor',
    body: message ?? 'It did not succeed.',
    linkLabel: 'See the outcome',
  }),
  [COMMAND_STATUS.BLOCKED]: (message) => ({
    state: INBOX_STATE.FAILED,
    tone: 'warning',
    body: message ?? 'It was stopped before it started. Nothing changed.',
    linkLabel: 'See why',
  }),
  [COMMAND_STATUS.UNCERTAIN]: () => ({
    state: INBOX_STATE.ATTENTION,
    tone: 'warning',
    rings: 'problem',
    body: 'It was interrupted, and Flui cannot tell whether it happened. It is not sent again until you check.',
    linkLabel: 'Check it',
  }),
};

function toldBy(
  proposal: ActionProposalEntity,
  command?: AgentCommandEntity | null,
): Told {
  if (command) return OUTCOME[command.status](command.message);
  if (proposal.status === PROPOSAL_STATUS.PENDING) {
    const who = proposal.requester?.keyName;
    return {
      state: INBOX_STATE.WAITING,
      tone: 'warning',
      body: who
        ? `"${who}" asks for your answer.`
        : 'An agent asks for your answer.',
      linkLabel: 'Answer',
    };
  }
  return {
    state: INBOX_STATE.CLOSED,
    tone: 'info',
    body:
      proposal.status === PROPOSAL_STATUS.DENIED
        ? 'You said no. Nothing changed.'
        : 'It is no longer waiting for an answer.',
    quiet: true,
    linkLabel: 'See the request',
  };
}

export function requestTopic(proposalId: string): string {
  return `request:${proposalId}`;
}

/** The request as its own rows say it is now, whatever event led here. */
export function requestNote(
  proposal: ActionProposalEntity,
  command?: AgentCommandEntity | null,
): InboxNote {
  const target = proposal.target;
  return {
    ...toldBy(proposal, command),
    recipientUserId: proposal.ownerUserId,
    topicKey: requestTopic(proposal.id),
    kind: INBOX_KIND.REQUEST,
    round: proposal.expiresAt ?? proposal.createdAt,
    openUntil: proposal.expiresAt ?? null,
    title: capitalised(proposal.sentence),
    link: `${PROPOSAL_DECISION_PATH}/${encodeURIComponent(proposal.id)}`,
    applicationId: target?.type === 'application' ? target.id : null,
    projectId: target?.projectId ?? null,
    clusterId: target?.clusterId ?? null,
  };
}

function capitalised(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : 'A request';
}
