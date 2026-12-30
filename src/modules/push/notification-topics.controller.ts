import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseEnumPipe,
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { personOf } from '../account/account-sessions.controller';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { RequestWithWebSession } from '../auth/web-session/web-session.middleware';
import { EmailChoicesService } from '../observability/emails/email-choices.service';
import {
  ChooseNotificationTopicDto,
  ChooseSolvedNewsDto,
  NotificationTopicsDto,
} from './dto/notification-topics.dto';
import {
  NOTIFICATION_TOPICS,
  NotificationTopic,
} from './notification-topics.core';
import { NotificationTopicsService } from './notification-topics.service';

const TOPIC = Object.fromEntries(NOTIFICATION_TOPICS.map((t) => [t, t]));

/** What reaches the caller besides the Inbox. Always the caller's own; never an agent's to read or change. */
@ApiTags('account')
@ApiBearerAuth()
@Controller('account/notifications')
export class NotificationTopicsController {
  constructor(
    private readonly topics: NotificationTopicsService,
    private readonly emails: EmailChoicesService,
  ) {}

  @Get('topics')
  @ApiOperation({
    summary: 'What reaches you besides the Inbox, on your devices and by email',
  })
  @ApiOkResponse({ type: NotificationTopicsDto })
  async told(
    @Req() req: RequestWithWebSession,
  ): Promise<NotificationTopicsDto> {
    personOf(req);
    return this.topics.of(req.user as AuthenticatedUser);
  }

  @Put('topics/:topic')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Hear about one kind of news on all your devices, or stop. The Inbox keeps it all.',
  })
  @ApiParam({ name: 'topic', enum: NOTIFICATION_TOPICS })
  @ApiNoContentResponse()
  async choose(
    @Req() req: RequestWithWebSession,
    @Param('topic', new ParseEnumPipe(TOPIC)) topic: NotificationTopic,
    @Body() dto: ChooseNotificationTopicDto,
  ): Promise<void> {
    personOf(req);
    await this.topics.choose(req.user as AuthenticatedUser, topic, dto.on);
  }

  @Put('solved')
  @HttpCode(204)
  @ApiOperation({ summary: 'How you hear that a problem is over' })
  @ApiNoContentResponse()
  async chooseSolved(
    @Req() req: RequestWithWebSession,
    @Body() dto: ChooseSolvedNewsDto,
  ): Promise<void> {
    await this.emails.chooseSolved(personOf(req), dto.solved);
  }
}
