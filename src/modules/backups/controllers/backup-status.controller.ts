import { Controller, Get, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { BackupStatusService } from '../services/backup-status.service';
import {
  PlatformReadiness,
  PlatformReadinessService,
} from '../services/platform-readiness.service';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';

@ApiTags('Backups')
@ApiBearerAuth()
@Controller('backups')
@RequireSection('backup')
export class BackupStatusController {
  constructor(
    private readonly service: BackupStatusService,
    private readonly readiness: PlatformReadinessService,
  ) {}

  private userId(req: Request): string {
    const u = req.user as { userId?: string; id?: string } | undefined;
    return u?.id ?? u?.userId ?? '00000000-0000-0000-0000-000000000000';
  }

  @Get('status')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  async status(@Req() req: Request) {
    return this.service.getStatus(this.userId(req));
  }

  @Get('platform/readiness')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Whether Flui could be rebuilt from its backup today',
    description:
      'Each condition a rebuild depends on that the installation can see: a platform backup that is on, somewhere to write, a copy outside the provider of the control cluster, a platform key, a good backup newer than anything added since, and a backup decision for every volume with data. A false condition carries the command that fixes it. The key kept on your workstation is checked by `flui backup platform status`.',
  })
  platformReadiness(): Promise<PlatformReadiness> {
    return this.readiness.check();
  }
}
