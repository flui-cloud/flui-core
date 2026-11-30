import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiExcludeEndpoint,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { Public } from '../../auth/decorators/public.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { AppIdentityEmailStatusDto } from '../../mail/dto/identity-email.dto';
import type { IdentityEmailReceipt } from '../../mail/services/identity-email.service';
import { IDENTITY_SIGNATURE_HEADER } from '../../mail/utils/identity-email-signature.util';
import { AppIdentityEmailService } from '../services/app-identity-email.service';

/**
 * Where an identity install hands over its sign-in mail. Public for the same
 * reason as the system address, and verified inside against the key that
 * install issued: no other install's key, nor the system's, is accepted here.
 */
@ApiTags('Webhooks')
@Controller('identity/email/installs')
export class AppIdentityEmailController {
  constructor(private readonly mail: AppIdentityEmailService) {}

  @Post(':installId')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  receive(
    @Param('installId') installId: string,
    @Headers(IDENTITY_SIGNATURE_HEADER) signature: string | undefined,
    @Req() req: RawBodyRequest<Request>,
    @Body() body: unknown,
  ): Promise<IdentityEmailReceipt> {
    return this.mail.receive(
      installId,
      signature,
      req.rawBody ?? Buffer.alloc(0),
      body,
    );
  }
}

@ApiTags('Mail')
@Controller('mail/identity/installs')
@ApiBearerAuth()
@RequireSection('mail')
export class MailIdentityInstallsController {
  constructor(private readonly mail: AppIdentityEmailService) {}

  @Get(':installId')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary: 'Whether an identity install’s sign-in mail goes through Flui',
    description:
      'The identity install sends its invitations, verification and password-reset mail to Flui, ' +
      'which sends it through the transactional provider under the install’s own name and ceilings.',
  })
  @ApiResponse({ status: 200, type: AppIdentityEmailStatusDto })
  status(
    @Param('installId', ParseUUIDPipe) installId: string,
  ): Promise<AppIdentityEmailStatusDto> {
    return this.mail.status(installId);
  }

  @Post(':installId/sync')
  @HttpCode(HttpStatus.OK)
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Point an identity install at Flui for its mail now',
    description:
      'Idempotent. With a transactional sender ready, makes sure the identity install has an ' +
      'active HTTP email provider pointing at Flui and that Flui holds its signing key. ' +
      'Without one, leaves the install as it is and reports why.',
  })
  @ApiResponse({ status: 200, type: AppIdentityEmailStatusDto })
  sync(
    @Param('installId', ParseUUIDPipe) installId: string,
  ): Promise<AppIdentityEmailStatusDto> {
    return this.mail.sync(installId);
  }
}
