import { Controller, Get, Query, Req } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { createHash } from 'node:crypto';
import { noteDataAccess } from '../audit/audit-request';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { SECTION } from '../iam/constants/iam-sections';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { LogEventsService } from './log-events.service';
import {
  LogEventsDto,
  LogEventsQueryDto,
  LogOverviewDto,
  LogScopeQueryDto,
  LogsDto,
  LogsQueryDto,
  SignInsDto,
  SignInsQueryDto,
} from './log.dto';
import { SignInsService } from './sign-ins.service';
import { LogsService } from './logs.service';

const WATCHING_MS = 10 * 60_000;

/**
 * Not marked as a data door: who holds no data still reads what their servers
 * wrote. Access to data is asked for each application, in `LogReachService`.
 */
@ApiTags('Logs')
@ApiBearerAuth()
@Controller('logs')
export class LogsController {
  private readonly noted = new Map<string, number>();

  constructor(
    private readonly logs: LogsService,
    private readonly events: LogEventsService,
    private readonly signIns: SignInsService,
  ) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'What was written, by your applications, servers and Flui',
    description:
      'Newest first, in one list. Lines of an application need access to its data; those of servers and of Flui need to manage the infrastructure. What you may not read is left out. Kept for 7 days.',
  })
  @ApiOkResponse({ type: LogsDto })
  async lines(
    @Query() query: LogsQueryDto,
    @Req() req: Request,
  ): Promise<LogsDto> {
    const user = req.user as AuthenticatedUser;
    const { answer, read } = await this.logs.lines(user, query);
    if (read && this.isNews(user.userId, read, !!query.after)) {
      noteDataAccess(req, read);
    }
    return answer;
  }

  @Get('overview')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'Who wrote how much, and when',
    description:
      'Every source you may read with how many errors and warnings it wrote, and the same over time for the ones asked for. Counts only, no lines.',
  })
  @ApiOkResponse({ type: LogOverviewDto })
  overview(
    @Query() query: LogScopeQueryDto,
    @Req() req: Request,
  ): Promise<LogOverviewDto> {
    return this.logs.overview(req.user as AuthenticatedUser, query);
  }

  @Get('events')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'What happened meanwhile: problems, their end, and changes',
    description:
      'To read next to the lines of the same time. Who has only applications is told that the server under them had a problem, not which one.',
  })
  @ApiOkResponse({ type: LogEventsDto })
  happened(
    @Query() query: LogEventsQueryDto,
    @Req() req: Request,
  ): Promise<LogEventsDto> {
    return this.events.between(req.user as AuthenticatedUser, query);
  }

  @Get('sign-ins')
  @RequireSection(SECTION.INFRASTRUCTURE)
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Who tried to sign in to a server, and who did',
    description:
      'Refused connections by address and by the name they tried, and the sign-ins that worked, from what the SSH of the server wrote.',
  })
  @ApiOkResponse({ type: SignInsDto })
  whoSignedIn(
    @Query() query: SignInsQueryDto,
    @Req() req: Request,
  ): Promise<SignInsDto> {
    return this.signIns.on(req.user as AuthenticatedUser, query);
  }

  /** Someone watching live asks every few seconds: on record that is one reading of the same things, renewed. */
  private isNews(
    userId: string,
    read: Record<string, string>,
    following: boolean,
  ): boolean {
    const now = Date.now();
    const what = createHash('sha256')
      .update(JSON.stringify([userId, read]))
      .digest('base64');
    const last = this.noted.get(what) ?? 0;
    if (following && now - last < WATCHING_MS) return false;
    if (this.noted.size > 1_000) this.noted.clear();
    this.noted.set(what, now);
    return true;
  }
}
