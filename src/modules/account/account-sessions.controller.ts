import {
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { RequestWithApiKey } from '../auth/strategies/api-key.strategy';
import { actorFromRequest } from '../auth/utils/actor.util';
import { hasApplicationLimits } from '../auth/utils/credential-ceiling.util';
import { EndedSessionsDto, WebSessionDto } from '../auth/dto/web-session.dto';
import {
  RequestWithWebSession,
  currentSession,
} from '../auth/web-session/web-session.middleware';
import { WebSessionService } from '../auth/web-session/web-session.service';
import { PushService } from '../push/push.service';
import { AGENT_MAY_NOT_MANAGE_ACCOUNT_CODE } from './account.controller';

/** The browsers signed in as the caller. Always the caller's own; never an agent's to read or end. */
@ApiTags('account')
@ApiBearerAuth()
@Controller('account/sessions')
export class AccountSessionsController {
  constructor(
    private readonly sessions: WebSessionService,
    private readonly push: PushService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'The browsers signed in to your account' })
  @ApiOkResponse({ type: [WebSessionDto] })
  async list(@Req() req: RequestWithWebSession): Promise<WebSessionDto[]> {
    const here = currentSession(req);
    const userId = personOf(req);
    const [sessions, told] = await Promise.all([
      this.sessions.listFor(userId),
      this.push.toldAmong(userId),
    ]);
    return sessions.map((s) => ({
      id: s.id,
      device: s.device,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      expiresAt: s.expiresAt,
      current: s.id === here,
      notifications: told.has(s.id),
    }));
  }

  @Delete()
  @ApiOperation({
    summary: 'Sign out every browser but this one',
    description: 'Called with an API key, it signs out every browser.',
  })
  @ApiOkResponse({ type: EndedSessionsDto })
  async endOthers(
    @Req() req: RequestWithWebSession,
  ): Promise<EndedSessionsDto> {
    const ended = await this.sessions.end(
      { userId: personOf(req), except: currentSession(req) },
      'signed-out-elsewhere',
    );
    return { ended };
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Sign one browser out' })
  @ApiOkResponse({ type: EndedSessionsDto })
  async endOne(
    @Req() req: RequestWithWebSession,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<EndedSessionsDto> {
    const ended = await this.sessions.end(
      { userId: personOf(req), id },
      'signed-out-elsewhere',
    );
    if (!ended) throw new NotFoundException('That session is already over');
    return { ended };
  }
}

/** The person asking, about their own account; an agent or a limited key is refused. */
export function personOf(req: RequestWithWebSession): string {
  const user = req.user as AuthenticatedUser | undefined;
  if (!user) throw new ForbiddenException('Unauthenticated');
  const actor = actorFromRequest(
    req as unknown as Parameters<typeof actorFromRequest>[0] &
      RequestWithApiKey,
  );
  if (actor.kind === 'agent' || hasApplicationLimits(user)) {
    throw new ForbiddenException({
      statusCode: 403,
      code: AGENT_MAY_NOT_MANAGE_ACCOUNT_CODE,
      message:
        'An agent credential or a limited key cannot read or end the sessions of the account it acts for. Ask the person to do it themselves.',
    });
  }
  return user.userId;
}
