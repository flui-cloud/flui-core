import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { personOf } from '../account/account-sessions.controller';
import {
  RequestWithWebSession,
  currentSession,
} from '../auth/web-session/web-session.middleware';
import { PushStateDto, PushTestDto, TurnOnPushDto } from './dto/push.dto';
import { PushService } from './push.service';

export const PUSH_NEEDS_SIGN_IN_CODE = 'PUSH_NEEDS_SIGN_IN';

/** Notifications on the caller's own browsers. Always the caller's own; never an agent's to read or change. */
@ApiTags('account')
@ApiBearerAuth()
@Controller('account/notifications')
export class PushController {
  constructor(private readonly push: PushService) {}

  @Get()
  @ApiOperation({ summary: 'Whether this browser is told what is new' })
  @ApiOkResponse({ type: PushStateDto })
  async state(@Req() req: RequestWithWebSession): Promise<PushStateDto> {
    const userId = personOf(req);
    const sessionId = currentSession(req);
    const device = sessionId ? await this.push.of(userId, sessionId) : null;
    return {
      available: !!sessionId,
      publicKey: this.push.publicKey,
      browser: sessionId,
      on: !!device,
      everything: device?.everything ?? false,
    };
  }

  @Put()
  @HttpCode(204)
  @ApiOperation({ summary: 'Tell this browser what is new' })
  @ApiNoContentResponse()
  async turnOn(
    @Req() req: RequestWithWebSession,
    @Body() dto: TurnOnPushDto,
  ): Promise<void> {
    await this.push.turnOn(
      { userId: personOf(req), sessionId: browserOf(req) },
      dto,
      dto.everything,
    );
  }

  @Delete()
  @HttpCode(204)
  @ApiOperation({ summary: 'Stop telling this browser' })
  @ApiNoContentResponse()
  async turnOff(@Req() req: RequestWithWebSession): Promise<void> {
    await this.push.turnOff(personOf(req), browserOf(req));
  }

  @Delete(':sessionId')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Stop telling another of your browsers, without signing it out',
  })
  @ApiNoContentResponse()
  async turnOffOther(
    @Req() req: RequestWithWebSession,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
  ): Promise<void> {
    if (!(await this.push.turnOff(personOf(req), sessionId))) {
      throw new NotFoundException('That browser has no notifications');
    }
  }

  @Post('test')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Send one notification to this browser' })
  @ApiOkResponse({ type: PushTestDto })
  async test(@Req() req: RequestWithWebSession): Promise<PushTestDto> {
    const outcomes = await this.push.test(personOf(req), browserOf(req));
    return { sent: outcomes.includes('sent') };
  }
}

function browserOf(req: RequestWithWebSession): string {
  const sessionId = currentSession(req);
  if (!sessionId) {
    throw new ForbiddenException({
      statusCode: 403,
      code: PUSH_NEEDS_SIGN_IN_CODE,
      message:
        'Notifications are turned on from the browser that will show them, signed in to the dashboard.',
    });
  }
  return sessionId;
}
