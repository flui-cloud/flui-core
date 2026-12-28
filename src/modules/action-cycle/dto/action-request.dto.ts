import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { COMMAND_STATUS, isTerminal } from '../commands/command.core';
import {
  PROPOSAL_STATUS,
  asksEveryTime,
  isProposalLive,
} from '../action-cycle.core';
import { ActionProposalEntity } from '../entities/action-proposal.entity';
import { AgentCommandEntity } from '../entities/agent-command.entity';
import { expectedName } from '../action-cycle.answers';

export class RequestParameterDto {
  @ApiProperty() name: string;
  @ApiProperty({ description: 'A value that could be a secret says so.' })
  value: string;
}

export class RequestTargetDto {
  @ApiProperty({ example: 'application' }) type: string;
  @ApiProperty() id: string;
  @ApiPropertyOptional() name?: string;
  @ApiPropertyOptional() clusterId?: string;
  @ApiPropertyOptional() clusterName?: string;
  @ApiPropertyOptional() projectId?: string;
  @ApiPropertyOptional() projectName?: string;
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    description:
      'What the resource was when the agent asked. If any of it changes, the approval no longer holds.',
  })
  version?: Record<string, string | number | boolean | null>;
}

export class RequestRequesterDto {
  @ApiPropertyOptional() keyId?: string;
  @ApiPropertyOptional() keyName?: string;
}

export class RequestCommandDto {
  @ApiProperty() id: string;
  @ApiProperty({
    enum: Object.values(COMMAND_STATUS),
    description:
      'AUTHORIZED: allowed, not started. RUNNING: being carried out. OBSERVING: sent, its result is being checked. ' +
      'SUCCEEDED: checked and true. FAILED: it did not get there. BLOCKED: never started, see `message`. ' +
      'UNCERTAIN: interrupted, and nobody can tell; it is not sent again until somebody checks.',
  })
  status: string;
  @ApiProperty({ description: 'Nothing more will change by itself.' })
  finished: boolean;
  @ApiPropertyOptional() reason?: string;
  @ApiPropertyOptional() message?: string;
  @ApiPropertyOptional() operationId?: string;
  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  observed?: Record<string, unknown>;
  @ApiPropertyOptional() startedAt?: Date;
  @ApiPropertyOptional() finishedAt?: Date;
}

export class ActionRequestDto {
  @ApiProperty() id: string;
  @ApiProperty({ enum: Object.values(PROPOSAL_STATUS) }) status: string;
  @ApiProperty({ description: 'Whether it can still be answered.' })
  open: boolean;
  @ApiProperty() ownerUserId: string;
  @ApiPropertyOptional({ nullable: true }) keyId?: string | null;
  @ApiProperty() action: string;
  @ApiPropertyOptional({ nullable: true }) routePath?: string | null;
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string' },
    nullable: true,
  })
  binding?: Record<string, string> | null;
  @ApiProperty() sentence: string;
  @ApiPropertyOptional({ nullable: true }) consequence?: string | null;
  @ApiProperty() offersAlways: boolean;
  @ApiProperty() asksEveryTime: boolean;
  @ApiPropertyOptional({ nullable: true }) estimateRef?: string | null;
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    nullable: true,
  })
  estimate?: Record<string, unknown> | null;
  @ApiProperty({ type: [RequestParameterDto] })
  parameters: RequestParameterDto[];
  @ApiPropertyOptional({ type: RequestTargetDto }) target?: RequestTargetDto;
  @ApiPropertyOptional({ type: RequestRequesterDto })
  requester?: RequestRequesterDto;
  @ApiProperty({ description: 'Allowing it takes typing `nameToType`.' })
  confirmByName: boolean;
  @ApiPropertyOptional() nameToType?: string;
  @ApiPropertyOptional({ nullable: true }) operationKey?: string | null;
  @ApiPropertyOptional({ nullable: true }) expiresAt?: Date | null;
  @ApiPropertyOptional({ nullable: true }) decidedAt?: Date | null;
  @ApiPropertyOptional({ nullable: true }) decidedByUserId?: string | null;
  @ApiPropertyOptional({ nullable: true }) concessionId?: string | null;
  @ApiProperty() createdAt: Date;
  @ApiProperty() updatedAt: Date;
  @ApiPropertyOptional({ type: RequestCommandDto })
  command?: RequestCommandDto;
}

export function toCommandDto(command: AgentCommandEntity): RequestCommandDto {
  return {
    id: command.id,
    status: command.status,
    finished: isTerminal(command.status),
    reason: command.reason ?? undefined,
    message: command.message ?? undefined,
    operationId: command.operationId ?? undefined,
    observed: command.observed ?? undefined,
    startedAt: command.dispatchedAt ?? undefined,
    finishedAt: command.finishedAt ?? undefined,
  };
}

/** With an edge and a credential to give it to, "always" is left out only because this is asked every time. */
function withheld({ offersAlways, binding, keyId }: ActionProposalEntity) {
  return !offersAlways && !!binding && !!keyId;
}

/** What goes with it is in the sentence, by name. */
function shownTarget(
  target: ActionProposalEntity['target'],
): RequestTargetDto | undefined {
  if (!target) return undefined;
  const { taken: _, ...shown } = target;
  return shown;
}

/** Field by field: the row also holds the sealed arguments and the requester's roles. */
export function toRequestDto(
  p: ActionProposalEntity,
  command?: AgentCommandEntity,
): ActionRequestDto {
  return {
    id: p.id,
    status: p.status,
    open: isProposalLive(p),
    ownerUserId: p.ownerUserId,
    keyId: p.keyId,
    action: p.action,
    routePath: p.routePath,
    binding: p.binding,
    sentence: p.sentence,
    consequence: p.consequence,
    offersAlways: p.offersAlways,
    asksEveryTime: asksEveryTime(p.action) || withheld(p),
    estimateRef: p.estimateRef,
    estimate: p.estimate,
    parameters: p.parameters ?? [],
    target: shownTarget(p.target),
    requester: p.requester
      ? { keyId: p.requester.keyId, keyName: p.requester.keyName }
      : undefined,
    confirmByName: !!p.confirmByName,
    nameToType: p.confirmByName ? expectedName(p) : undefined,
    operationKey: p.operationKey,
    expiresAt: p.expiresAt,
    decidedAt: p.decidedAt,
    decidedByUserId: p.decidedByUserId,
    concessionId: p.concessionId,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    command: command ? toCommandDto(command) : undefined,
  };
}
