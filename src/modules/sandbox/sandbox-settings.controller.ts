import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Put,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { SECTION } from '../iam/constants/iam-sections';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import {
  SandboxSettingsDto,
  SetSandboxClusterDto,
  UpdateSandboxSettingsDto,
} from './dto/sandbox-settings.dto';
import { SandboxSettingsService } from './services/sandbox-settings.service';

/**
 * The pause, the number of areas and the cluster live in the database, not in
 * the API's ConfigMap: that object is replaced whole, read only at start, and
 * put back to its file when the cluster reapplies its own manifests.
 */
@ApiTags('Sandbox')
@Controller('sandbox/settings')
export class SandboxSettingsController {
  constructor(private readonly settings: SandboxSettingsService) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.SANDBOX_OPERATE)
  @ApiOperation({
    summary: 'Whether guests may deploy, how many areas, and on which cluster',
    description:
      'Each value says whether it was set here or comes from the environment.',
  })
  @ApiResponse({ status: 200, type: SandboxSettingsDto })
  view(): Promise<SandboxSettingsDto> {
    return this.settings.view();
  }

  @Patch()
  @HttpCode(HttpStatus.OK)
  @RequirePermission(IAM_PERMISSION.SANDBOX_OPERATE)
  @ApiOperation({
    summary: 'Pause or resume new guest areas, or change how many may be held',
    description:
      'In force on every replica within seconds, with no restart. Null returns a setting to the environment. Pausing turns nobody out: guests keep their areas until they end, and people the owner invited can still take an area.',
  })
  @ApiResponse({ status: 200, type: SandboxSettingsDto })
  update(
    @Body() body: UpdateSandboxSettingsDto,
    @Req() req: Request,
  ): Promise<SandboxSettingsDto> {
    const user = req.user as AuthenticatedUser | undefined;
    return this.settings.update(body, user?.userId ?? null);
  }

  @Put('cluster')
  @HttpCode(HttpStatus.OK)
  @RequireSection(SECTION.INFRASTRUCTURE)
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Choose the workload cluster new guest areas are built on',
    description:
      'Areas waiting on the previous cluster are retired and rebuilt on the new one. Refused with 400 for the control cluster, and with 409 while guests hold areas on the previous cluster, unless `force`: those areas stay where they are until they end.',
  })
  @ApiResponse({ status: 200, type: SandboxSettingsDto })
  @ApiResponse({
    status: 409,
    description: 'Guests hold areas on the current cluster',
  })
  setCluster(
    @Body() body: SetSandboxClusterDto,
    @Req() req: Request,
  ): Promise<SandboxSettingsDto> {
    const user = req.user as AuthenticatedUser | undefined;
    return this.settings.setCluster(
      body.clusterId,
      user?.userId ?? null,
      body.force === true,
    );
  }
}
