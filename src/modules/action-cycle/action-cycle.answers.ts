import { ForbiddenException, HttpException, HttpStatus } from '@nestjs/common';
import {
  ACTION_PROPOSAL_CODE,
  ACTION_PROPOSAL_DENIED_CODE,
  nameToType,
} from './action-cycle.core';
import { COMMAND_CODE } from './commands/command.core';
import { ActionProposalEntity } from './entities/action-proposal.entity';
import { AgentCommandEntity } from './entities/agent-command.entity';

/** What a client is told about its own request, in place of the result it asked for. */
export function denied(proposal: ActionProposalEntity): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    code: ACTION_PROPOSAL_DENIED_CODE,
    message:
      'This exact call was refused by the person you act for, and the answer stands. ' +
      'Do NOT retry it: nothing about the call changes the answer. Say what was refused ' +
      'and ask for a different course of action.',
    proposalId: proposal.id,
    action: proposal.action,
  });
}

export function commandRefusal(
  proposal: ActionProposalEntity,
  command: AgentCommandEntity | null,
  status: HttpStatus,
  code: string,
  decideUrl: string,
): HttpException {
  const said = command?.message ? ` ${command.message}` : '';
  const words: Record<string, string> = {
    [COMMAND_CODE.RUNNING]: `Allowed, and Flui is carrying it out: ${proposal.sentence}.${said} Do not send it again; read the request to follow it.`,
    [COMMAND_CODE.FAILED]:
      (command?.reason === 'partly_done'
        ? `This was only carried out in part: ${proposal.sentence}.${said}`
        : `This was not carried out: ${proposal.sentence}.${said}`) +
      (proposal.operationKey
        ? ' This operation key keeps this answer: use a new key to ask again.'
        : ''),
    [COMMAND_CODE.UNCERTAIN]: `Flui cannot tell whether this went through: ${proposal.sentence}.${said} It will not be sent again until somebody has checked.`,
  };
  return new HttpException(
    {
      statusCode: status,
      code,
      message: words[code],
      proposalId: proposal.id,
      action: proposal.action,
      sentence: proposal.sentence,
      commandStatus: command?.status ?? proposal.status,
      commandReason: command?.reason ?? undefined,
      operationId: command?.operationId ?? undefined,
      decideUrl,
    },
    status,
  );
}

export function waiting(
  proposal: ActionProposalEntity,
  decideUrl: string,
): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    code: ACTION_PROPOSAL_CODE,
    message:
      `This call needs a person to allow it first. It has been raised as a request: ${proposal.sentence}. ` +
      'This is a WAIT, not a failure and not a permission problem — nothing was changed. ' +
      'Once the person says yes, Flui carries it out by itself: you do not have to stay connected. ' +
      'Read the request to learn the outcome, and do not vary the arguments to get around it.',
    proposalId: proposal.id,
    action: proposal.action,
    sentence: proposal.sentence,
    offersAlways: proposal.offersAlways,
    estimateRef: proposal.estimateRef ?? undefined,
    consequence: proposal.consequence ?? undefined,
    parameters: proposal.parameters ?? undefined,
    ...proposal.requester?.told,
    nameToType: proposal.confirmByName ? expectedName(proposal) : undefined,
    // Where a person answers. Stated by the API rather than assembled by each
    // surface: the MCP server turns this refusal into a URL elicitation, and a
    // second copy of "which page decides a request" would be a second thing
    // to keep in step with the interface.
    decideUrl,
    expiresAt: proposal.expiresAt?.toISOString(),
  });
}

/** The name the person has to type, as stored with the request. */
export function expectedName(
  proposal: Pick<ActionProposalEntity, 'action' | 'binding' | 'target'>,
): string | undefined {
  return nameToType(
    proposal.action,
    proposal.binding ?? {},
    proposal.target?.name,
  );
}
