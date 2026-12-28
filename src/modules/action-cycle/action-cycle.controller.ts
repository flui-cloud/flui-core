import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { ActionCycleService } from './action-cycle.service';
import { DecideProposalDto, SettleCommandDto } from './dto/decide-proposal.dto';
import { ActionRequestDto, toRequestDto } from './dto/action-request.dto';
import { AgentConcessionEntity } from './entities/agent-concession.entity';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { actorFromRequest, keyIdOf } from '../auth/utils/actor.util';
import { hasApplicationLimits } from '../auth/utils/credential-ceiling.util';
import { RequestWithApiKey } from '../auth/strategies/api-key.strategy';

export const AGENT_MAY_NOT_DECIDE_CODE = 'AGENT_MAY_NOT_DECIDE';
export const KEY_MAY_NOT_DECIDE_CODE = 'KEY_MAY_NOT_DECIDE';

/**
 * The routes a person answers a request on, and manages what they have already
 * allowed.
 *
 * Three properties of this controller are load-bearing:
 *
 *  - **an agent cannot answer its own request.** An agent credential is issued
 *    *as* its principal, so without this line the applicant holds the
 *    approver's pen and the whole cycle is a formality it performs on itself.
 *    The refusal is on the actor kind — the credential's ceiling, or the
 *    agentic surface the call came through — and not on a permission, because
 *    the person's permissions are exactly what the agent is carrying. It is
 *    also what keeps the portal's assistant on the applicant's side of the
 *    table: a chat answering its own request is refused here, while the same
 *    person answering from the dashboard is not;
 *  - **no `@RequireSection`.** A sandbox guest holds no section at all beyond
 *    its own things, and a request it cannot answer is a request that stops the
 *    trial dead. These routes are also listed in the fence's "own" set for the
 *    same reason: deciding is a write, and the read-only third state of a
 *    section does not reach it;
 *  - **ownership, not authority.** A request is addressed to somebody. Holding
 *    the whole instance is not standing to answer a question asked of another
 *    person, so every read and write here is filtered by `ownerUserId` and a
 *    row belonging to somebody else answers 404, not 403.
 */
@ApiTags('Agent - Action cycle')
@ApiBearerAuth()
@Controller('agent')
export class ActionCycleController {
  constructor(private readonly cycle: ActionCycleService) {}

  @Get('proposals')
  @ApiOperation({
    summary: 'Requests your agents have raised, and what became of each',
  })
  @ApiResponse({ status: 200, type: [ActionRequestDto] })
  async listProposals(
    @Req() req: Request,
    @Query('status') status?: string,
  ): Promise<ActionRequestDto[]> {
    const proposals = await this.cycle.listProposals(
      this.userId(req),
      status,
      askingKey(req),
    );
    const commands = new Map(
      (await this.cycle.commandsFor(proposals.map((p) => p.id))).map((c) => [
        c.proposalId,
        c,
      ]),
    );
    return proposals.map((p) => toRequestDto(p, commands.get(p.id)));
  }

  @Get('proposals/:id')
  @ApiOperation({
    summary: 'One request: what was asked, the answer, and the outcome',
    description:
      'Reading decides nothing. After a yes, `command` says what Flui did about it: follow it until `finished`.',
  })
  @ApiResponse({ status: 200, type: ActionRequestDto })
  async getProposal(
    @Req() req: Request,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ActionRequestDto> {
    const proposal = await this.cycle.ownProposal(
      id,
      this.userId(req),
      askingKey(req),
    );
    const [command] = await this.cycle.commandsFor([id]);
    if (command && askingKey(req) !== undefined) {
      await this.cycle.readByRequester(command);
    }
    return toRequestDto(proposal, command);
  }

  @Post('proposals/:id/decide')
  @ApiOperation({
    summary: 'Answer a request: once, always, or no',
    description:
      'A yes is recorded together with the command that carries it out: Flui runs it by itself, ' +
      'after checking again who asked, what they may do and that the resource has not changed. ' +
      'The agent and this browser may both be gone. A second answer is refused with 409 ACTION_ALREADY_DECIDED.',
  })
  async decide(
    @Req() req: Request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideProposalDto,
  ): Promise<{
    proposal: ActionRequestDto;
    concession: AgentConcessionEntity | null;
  }> {
    this.refuseAgents(req);
    this.refuseKeys(req);
    const { proposal, concession, command } = await this.cycle.decideProposal(
      id,
      {
        userId: this.userId(req),
        roles: (req.user as AuthenticatedUser).roles,
      },
      dto.decision,
      { confirmName: dto.confirmName, expiresInDays: dto.expiresInDays },
    );
    return {
      proposal: toRequestDto(proposal, command),
      concession: concession ?? null,
    };
  }

  @Post('proposals/:id/check')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Look again at a request whose outcome could not be told',
    description: 'Reads the real state. It never sends the change again.',
  })
  @ApiResponse({ status: 200, type: ActionRequestDto })
  async check(
    @Req() req: Request,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ActionRequestDto> {
    await this.cycle.ownProposal(id, this.userId(req), askingKey(req));
    const { proposal, command } = await this.cycle.recheck(
      id,
      this.userId(req),
    );
    return toRequestDto(proposal, command);
  }

  @Post('proposals/:id/settle')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Say whether a change of uncertain outcome went through',
    description:
      'For the person who went and looked. Until then the same change cannot be asked for again.',
  })
  @ApiResponse({ status: 200, type: ActionRequestDto })
  async settle(
    @Req() req: Request,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SettleCommandDto,
  ): Promise<ActionRequestDto> {
    this.refuseAgents(req);
    this.refuseKeys(req);
    const { proposal, command } = await this.cycle.settle(
      id,
      this.userId(req),
      dto.happened,
    );
    return toRequestDto(proposal, command);
  }

  @Get('concessions')
  @ApiOperation({ summary: 'What your agents may do without asking' })
  async listConcessions(@Req() req: Request) {
    return this.cycle.listConcessions(this.userId(req), limitedKey(req));
  }

  @Get('concessions/:id/operations')
  @ApiOperation({
    summary: 'What is still running under this concession',
    description:
      'The revoke dialog asks for this first. Revoking stops future departures ' +
      'at once and does not abort what has already left, so a person deciding to ' +
      'take a permission back is entitled to see what continues either way.',
  })
  async runningUnder(@Req() req: Request, @Param('id') id: string) {
    await this.cycle.ownConcession(id, this.userId(req), limitedKey(req));
    const running = await this.cycle.runningUnder(id);
    return running.map((operation) => ({
      id: operation.id,
      operationType: operation.operationType,
      status: operation.status,
      progress: operation.progress,
      resourceName: operation.resourceName,
      startedAt: operation.startedAt,
    }));
  }

  @Delete('concessions/:id')
  @ApiOperation({
    summary: 'Take a standing permission back',
    description:
      'Immediate and total for anything that has not started. Pass stop=true to ' +
      'also ask the operations already running under it to stop at their next ' +
      'step boundary — never mid-step, because a provisioning cut in half leaves ' +
      'paid-for resources orphaned.',
  })
  async revoke(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('stop') stop?: string,
  ) {
    this.refuseAgents(req);
    await this.cycle.ownConcession(id, this.userId(req), limitedKey(req));
    return this.cycle.revoke(id, this.userId(req), stop === 'true');
  }

  private userId(req: Request): string {
    const user = req.user as AuthenticatedUser | undefined;
    if (!user) throw new ForbiddenException('Unauthenticated');
    return user.userId;
  }

  /**
   * The line without which the cycle decides nothing.
   *
   * An agent presents its principal's own credential, so every permission check
   * on this route would pass. What separates the applicant from the approver
   * here is not what the credential may do — it is what it *is*, read off the
   * `mcp:*` ceiling and off the surface the call came through, never off
   * anything the caller says about itself.
   *
   * The assistant's own in-chat "yes" reaches this route deliberately on a
   * caller that declares **no** surface: it is the person answering, not their
   * copilot, and a caller that got that wrong would be refused right here.
   */
  private refuseAgents(req: Request): void {
    const actor = actorFromRequest(req as Request & RequestWithApiKey);
    if (actor.kind !== 'agent') return;
    throw new ForbiddenException({
      statusCode: 403,
      code: AGENT_MAY_NOT_DECIDE_CODE,
      message:
        'An agent credential cannot answer its own request. Ask the person you act ' +
        'for to allow it, then read the request to learn the outcome. Do not retry this one.',
    });
  }

  /**
   * The key `flui login` saves lies on the same computer as the agent, which
   * can read it: an answer signed with it would not show that a person gave it.
   */
  private refuseKeys(req: Request): void {
    const actor = actorFromRequest(req as Request & RequestWithApiKey);
    if (actor.kind !== 'key') return;
    throw new ForbiddenException({
      statusCode: 403,
      code: KEY_MAY_NOT_DECIDE_CODE,
      message:
        'A request is answered in the dashboard, signed in as the person it is addressed to, ' +
        'and not with an API key.',
    });
  }
}

/** An agent reads what it asked for itself, never what the person's other agents did. */
function askingKey(req: Request): string | null | undefined {
  const actor = actorFromRequest(req as Request & RequestWithApiKey);
  return actor.kind === 'agent' ? (actor.keyId ?? null) : limitedKey(req);
}

/** A key kept to a part of the installation is not told about the rest of it. */
function limitedKey(req: Request): string | null | undefined {
  return hasApplicationLimits(req.user as AuthenticatedUser | undefined)
    ? (keyIdOf(req) ?? null)
    : undefined;
}
