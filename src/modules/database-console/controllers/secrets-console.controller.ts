import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiOkResponse } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { AppOwnershipGuard } from '../guards/app-ownership.guard';
import { PlatformFoundationGuard } from '../guards/platform-foundation.guard';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { SecretsQueryService } from '../services/secrets-query.service';
import { SecretListEntry, SecretsServerInfo } from '../engine/secrets-engine';
import { SecretsConnectionInfo } from '../interfaces/secrets-connection';
import {
  SecretsDeleteDto,
  SecretsListDto,
  SecretsReadDto,
  SecretsUndeleteDto,
  SecretsWriteDto,
} from '../dto/secrets-console.dto';
import {
  SecretReadResponseDto,
  SecretReadResultDto,
} from '../dto/secret-read-response.dto';
import { DataDoor } from '../../iam/decorators/data-door.decorator';

/**
 * Secrets console (OpenBao KV v2): browse the path tree, read versioned secrets,
 * write, and soft-delete/destroy. Writes honour the request's read-only flag.
 * Paths may contain slashes, so they travel in the body, not the URL.
 */
@UseGuards(PlatformFoundationGuard, AppOwnershipGuard)
@DataDoor('application')
@Controller('applications/:id/secrets')
export class SecretsConsoleController {
  constructor(private readonly secrets: SecretsQueryService) {}

  @Get('connection-info')
  connectionInfo(
    @Param('id') id: string,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<SecretsConnectionInfo> {
    return this.secrets.connectionInfo({
      appId: id,
      fluiUserId: req.user.userId,
    });
  }

  @Get('server-info')
  serverInfo(
    @Param('id') id: string,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<SecretsServerInfo> {
    return this.secrets.serverInfo({ appId: id, fluiUserId: req.user.userId });
  }

  @Post('list')
  list(
    @Param('id') id: string,
    @Body() dto: SecretsListDto,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<SecretListEntry[]> {
    return this.secrets.list(
      { appId: id, fluiUserId: req.user.userId },
      dto.prefix ?? '',
    );
  }

  @Post('read')
  @ApiOkResponse({ type: SecretReadResultDto })
  read(
    @Param('id') id: string,
    @Body() dto: SecretsReadDto,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<SecretReadResultDto> {
    return this.secrets
      .read({ appId: id, fluiUserId: req.user.userId }, dto.path, dto.version)
      .then(
        (secret) =>
          new SecretReadResultDto(
            secret !== null,
            secret ? new SecretReadResponseDto(secret) : null,
          ),
      );
  }

  @Post('write')
  write(
    @Param('id') id: string,
    @Body() dto: SecretsWriteDto,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<{ version: number }> {
    return this.secrets.write(
      { appId: id, fluiUserId: req.user.userId },
      dto.path,
      dto.data,
      { readOnly: dto.readOnly !== false },
    );
  }

  @Post('undelete')
  @RequirePermission(IAM_PERMISSION.APP_WRITE)
  undelete(
    @Param('id') id: string,
    @Body() dto: SecretsUndeleteDto,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<{ ok: true }> {
    return this.secrets
      .undelete(
        { appId: id, fluiUserId: req.user.userId },
        dto.path,
        dto.version,
        {
          readOnly: dto.readOnly !== false,
        },
      )
      .then(() => ({ ok: true as const }));
  }

  @Post('delete')
  @RequirePermission(IAM_PERMISSION.APP_WRITE)
  delete(
    @Param('id') id: string,
    @Body() dto: SecretsDeleteDto,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<{ ok: true }> {
    return this.secrets
      .remove({ appId: id, fluiUserId: req.user.userId }, dto.path, {
        readOnly: dto.readOnly !== false,
        destroy: dto.destroy === true,
      })
      .then(() => ({ ok: true as const }));
  }
}
