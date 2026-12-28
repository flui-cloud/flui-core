import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import {
  IsObject,
  IsOptional,
  IsString,
  Length,
  MaxLength,
} from 'class-validator';
import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import { Public } from '../../auth/decorators/public.decorator';
import { deviceOf } from '../../auth/web-session/web-session.core';
import { FLUI_PAGE_HEADER } from '../../oidc/services/oidc-account.client';
import { deviceSetupPage, devicePagePolicy } from './device-setup.page';
import { DeviceSetupService } from './device-setup.service';

class TicketDto {
  @IsString()
  @Length(1, 8192)
  ticket: string;
}

class FinishDto extends TicketDto {
  @IsObject()
  credential: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;
}

const THROTTLE = { default: { ttl: 60_000, limit: 20 } };

/** Served at the sign-in address, where nobody is signed in to Flui: the ticket is the credential. */
@ApiExcludeController()
@Controller('device-setup')
@UseGuards(ThrottlerGuard)
@Throttle(THROTTLE)
export class DeviceSetupController {
  constructor(private readonly setup: DeviceSetupService) {}

  @Get()
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Header(FLUI_PAGE_HEADER, 'device-setup')
  page(@Req() req: Request, @Res() res: Response): void {
    const nonce = randomBytes(16).toString('base64');
    res
      .set('Content-Security-Policy', devicePagePolicy(nonce))
      .type('html')
      .send(deviceSetupPage(nonce, deviceOf(req.headers['user-agent'])));
  }

  @Post('options')
  @Public()
  @HttpCode(200)
  options(@Body() dto: TicketDto) {
    return this.setup.options(dto.ticket);
  }

  @Post('finish')
  @Public()
  @HttpCode(204)
  finish(@Body() dto: FinishDto): Promise<void> {
    return this.setup.finish(dto.ticket, dto.credential, dto.name ?? '');
  }
}
