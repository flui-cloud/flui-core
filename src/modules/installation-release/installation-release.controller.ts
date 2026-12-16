import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { InstallationKeys } from '../iam/decorators/installation-keys.decorator';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { InstallationReleaseService } from './installation-release.service';
import { ReleaseInstallationDto } from './dto/release-installation.dto';
import {
  InstallationReleasePlan,
  InstallationReleaseResult,
} from './installation-release.types';

// The step of destroying an installation that still needs its API, so it asks
// for what destroying a cluster asks.
@ApiTags('Installation')
@ApiBearerAuth()
@Controller('infrastructure/installation/release')
@RequireSection('infrastructure')
export class InstallationReleaseController {
  constructor(private readonly release: InstallationReleaseService) {}

  @Get('plan')
  @RequirePermission(IAM_PERMISSION.CLUSTER_DESTROY)
  @ApiOperation({
    summary: 'What releasing this installation would remove',
    description:
      'Read-only. Per cluster, the DNS records Flui published and would withdraw; per destination Flui provisioned, the backups and the bucket that would go if backups are deleted too.',
  })
  plan(): Promise<InstallationReleasePlan> {
    return this.release.plan();
  }

  @Post()
  @HttpCode(200)
  @RequirePermission(IAM_PERMISSION.CLUSTER_DESTROY)
  @InstallationKeys()
  @ApiOperation({
    summary: 'Release what this installation published',
    description:
      'Withdraws the DNS records Flui published for every cluster of the installation. With deleteBackups, also deletes the backups in the destinations Flui provisioned and the buckets it created once they are empty. Run before the servers are deleted: afterwards nothing can tell these records and buckets were Flui’s.',
  })
  run(@Body() dto: ReleaseInstallationDto): Promise<InstallationReleaseResult> {
    return this.release.release({ deleteBackups: dto.deleteBackups });
  }
}
