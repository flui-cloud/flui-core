import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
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
import {
  ConversationDto,
  ConversationScopeDto,
  ConversationSummaryDto,
} from '../dto/conversation.dto';
import { AssistantConversationsService } from '../services/assistant-conversations.service';
import {
  PersonRequest,
  personOnly,
} from '../services/conversation-person.util';

/** The caller's own chats. There is no id to pass to reach somebody else's. */
@ApiTags('Assistant')
@ApiBearerAuth()
@Controller('assistant/v1/conversations')
export class AssistantConversationsController {
  constructor(private readonly conversations: AssistantConversationsService) {}

  @Get()
  @ApiOperation({ summary: 'Your chats with the Assistant, last used first' })
  @ApiOkResponse({ type: [ConversationSummaryDto] })
  list(
    @Request() req: PersonRequest,
    @Query() scope: ConversationScopeDto,
  ): Promise<ConversationSummaryDto[]> {
    return this.conversations.list(personOnly(req), scope.projectId);
  }

  @Post()
  @ApiOperation({ summary: 'Start a chat' })
  @ApiOkResponse({ type: ConversationSummaryDto })
  create(
    @Request() req: PersonRequest,
    @Body() scope: ConversationScopeDto,
  ): Promise<ConversationSummaryDto> {
    return this.conversations.create(personOnly(req), scope.projectId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One of your chats, to pick it up again' })
  @ApiOkResponse({ type: ConversationDto })
  get(
    @Request() req: PersonRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ConversationDto> {
    return this.conversations.get(personOnly(req), id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete one of your chats' })
  remove(
    @Request() req: PersonRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.conversations.remove(personOnly(req), id);
  }

  @Delete()
  @ApiOperation({ summary: 'Delete all your chats' })
  removeAll(@Request() req: PersonRequest): Promise<{ removed: number }> {
    return this.conversations.removeAll(personOnly(req));
  }
}
