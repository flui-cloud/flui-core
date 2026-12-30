import {
  BadRequestException,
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
import { personOf } from '../../account/account-sessions.controller';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { RequestWithWebSession } from '../../auth/web-session/web-session.middleware';
import { ChooseEmailDto, EmailChoicesDto } from './email-choices.dto';
import { EmailChoicesService } from './email-choices.service';
import { EMAIL_TOPICS, EmailHow, EmailTopic } from './email-topics';

const TOPIC = Object.fromEntries(EMAIL_TOPICS.map((t) => [t, t]));

/** What the caller is emailed about. Always the caller's own; never an agent's to read or change. */
@ApiTags('account')
@ApiBearerAuth()
@Controller('account/emails')
export class EmailChoicesController {
  constructor(private readonly choices: EmailChoicesService) {}

  @Get()
  @ApiOperation({ summary: 'What you are emailed about' })
  @ApiOkResponse({ type: EmailChoicesDto })
  chosen(@Req() req: RequestWithWebSession): Promise<EmailChoicesDto> {
    personOf(req);
    return this.choices.of(req.user as AuthenticatedUser);
  }

  @Put(':topic')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Be emailed about one kind of news as it happens, once a day or never. The Inbox keeps it all.',
  })
  @ApiParam({ name: 'topic', enum: EMAIL_TOPICS })
  @ApiNoContentResponse()
  async choose(
    @Req() req: RequestWithWebSession,
    @Param('topic', new ParseEnumPipe(TOPIC)) topic: EmailTopic,
    @Body() dto: ChooseEmailDto,
  ): Promise<void> {
    personOf(req);
    const how = howOf(dto);
    if (!how) throw new BadRequestException('Say how: now, daily or never');
    await this.choices.choose(req.user as AuthenticatedUser, topic, how);
  }
}

function howOf({ how, on }: ChooseEmailDto): EmailHow | null {
  if (how) return how;
  if (on === undefined) return null;
  return on ? 'now' : 'never';
}
