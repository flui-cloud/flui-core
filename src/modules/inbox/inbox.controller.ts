import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Request,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Request as HttpRequest } from 'express';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { actorFromRequest } from '../auth/utils/actor.util';
import { hasApplicationLimits } from '../auth/utils/credential-ceiling.util';
import {
  InboxCountsDto,
  InboxDto,
  InboxItemDto,
  InboxItemsDto,
  InboxQueryDto,
  InboxReadDto,
} from './dto/inbox.dto';
import { INBOX_KIND, InboxKind } from './inbox.core';
import { InboxService } from './inbox.service';

type InboxRequest = HttpRequest & { user: AuthenticatedUser };

export const AGENT_MAY_NOT_TIDY_CODE = 'AGENT_MAY_NOT_CHANGE_INBOX';

/** Requests are read with their own route, and who was given access is nothing an agent needs. */
const FOR_THE_PERSON = new Set<InboxKind>([
  INBOX_KIND.REQUEST,
  INBOX_KIND.NOTICE,
]);

/** The caller's own Inbox. There is no id to pass to reach somebody else's. */
@ApiTags('Inbox')
@ApiBearerAuth()
@Controller('inbox')
export class InboxController {
  constructor(private readonly inbox: InboxService) {}

  @Get()
  @ApiOperation({
    summary: 'What you have to know or answer, last changed first',
  })
  @ApiOkResponse({ type: InboxDto })
  async list(
    @Request() req: InboxRequest,
    @Query() query: InboxQueryDto,
  ): Promise<InboxDto> {
    const inbox = await this.inbox.list(req.user, query.view ?? 'inbox');
    if (!isAgent(req)) return inbox;
    return {
      ...inbox,
      items: inbox.items.filter((i) => !FOR_THE_PERSON.has(i.kind)),
    };
  }

  @Get('counts')
  @ApiOperation({ summary: 'How much is unread and how much waits for you' })
  @ApiOkResponse({ type: InboxCountsDto })
  counts(@Request() req: InboxRequest): Promise<InboxCountsDto> {
    return this.inbox.counts(req.user);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One item, as it is now' })
  @ApiOkResponse({ type: InboxItemDto })
  async one(
    @Request() req: InboxRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<InboxItemDto> {
    const item = await this.inbox.one(req.user, id);
    if (!item || (isAgent(req) && FOR_THE_PERSON.has(item.kind))) {
      throw new NotFoundException('This is no longer in your Inbox');
    }
    return item;
  }

  @Post('read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark items, or everything, as read' })
  async read(
    @Request() req: InboxRequest,
    @Body() body: InboxReadDto,
  ): Promise<{ changed: number }> {
    return {
      changed: await this.inbox.markRead(personIn(req).userId, body.ids),
    };
  }

  @Post('archive')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Put items away. A request keeps waiting for your answer, and stays under "waiting"',
  })
  async archive(
    @Request() req: InboxRequest,
    @Body() body: InboxItemsDto,
  ): Promise<{ changed: number }> {
    return {
      changed: await this.inbox.archive(personIn(req).userId, body.ids),
    };
  }

  @Post('unarchive')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Bring archived items back' })
  async unarchive(
    @Request() req: InboxRequest,
    @Body() body: InboxItemsDto,
  ): Promise<{ changed: number }> {
    return {
      changed: await this.inbox.unarchive(personIn(req).userId, body.ids),
    };
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete one item. The activity log keeps what happened',
  })
  remove(
    @Request() req: InboxRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.inbox.remove(personIn(req).userId, id);
  }
}

function isAgent(req: InboxRequest): boolean {
  return (
    actorFromRequest(req as unknown as Parameters<typeof actorFromRequest>[0])
      .kind === 'agent'
  );
}

/** An agent that could mark things as read could hide from its person what it did; a limited key, what is not its own. */
function personIn(req: InboxRequest): AuthenticatedUser {
  if (isAgent(req) || hasApplicationLimits(req.user)) {
    throw new ForbiddenException({
      statusCode: 403,
      code: AGENT_MAY_NOT_TIDY_CODE,
      message:
        'An agent or a limited key can read the Inbox of the person, not change it.',
    });
  }
  return req.user;
}
