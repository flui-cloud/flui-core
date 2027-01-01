import {
  Patch,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { BackupDestinationsService } from '../services/backup-destinations.service';
import { CreateBackupDestinationDto } from '../dto/create-backup-destination.dto';
import { SetDestinationCostDto } from '../dto/set-destination-cost.dto';
import { ObjectStoragePresetDto } from '../dto/object-storage-preset.dto';
import { ObjectStoragePresetsService } from '../../storage/services/object-storage-presets.service';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { DataDoor } from '../../iam/decorators/data-door.decorator';
import { InstallationKeys } from '../../iam/decorators/installation-keys.decorator';
import { DestinationReleaseService } from '../services/destination-release.service';
import {
  DestinationReleasePlan,
  DestinationReleaseResult,
} from '../utils/destination-release.util';
import { personUserIdOf } from '../utils/person-user-id.util';
import { withoutKeys } from '../utils/destination-view.util';

@ApiTags('Backups')
@ApiBearerAuth()
@Controller('backup-destinations')
@RequireSection('backup')
export class BackupDestinationsController {
  constructor(
    private readonly service: BackupDestinationsService,
    private readonly presets: ObjectStoragePresetsService,
    private readonly destinationRelease: DestinationReleaseService,
  ) {}

  private userId(req: Request): string {
    return personUserIdOf(req);
  }

  // A destination's fields are substituted into manifests applied into the
  // cluster, into a pgBackRest configuration file and into a systemd unit on the
  // master — so creating one is an infrastructure act, and the sibling delete
  // already said so. The section alone let any account that can see the Backup
  // section create one.
  @Post()
  @DataDoor()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  async create(@Req() req: Request, @Body() dto: CreateBackupDestinationDto) {
    return withoutKeys(await this.service.create(this.userId(req), dto));
  }

  @Get()
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  async list(@Req() req: Request) {
    return (await this.service.list(this.userId(req))).map(withoutKeys);
  }

  /**
   * Declared before `:id` on purpose — Nest matches routes in order and would
   * otherwise read 'presets' as a destination id.
   */
  @Get('presets')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOkResponse({ type: [ObjectStoragePresetDto] })
  listPresets(): ObjectStoragePresetDto[] {
    return this.presets.list();
  }

  @Get(':id')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  async get(@Param('id') id: string) {
    return withoutKeys(await this.service.findById(id));
  }

  @Post(':id/test')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  async test(@Param('id') id: string) {
    return this.service.testConnection(id);
  }

  @Post(':id/refresh-usage')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  async refresh(@Param('id') id: string) {
    await this.service.refreshUsage(id);
    return { ok: true };
  }

  @Patch(':id/cost')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Set what this storage costs',
    description:
      'The price per GB per month the backup estimates use for this destination. null returns to the published list price when Flui has one for the provider.',
  })
  async setCost(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: SetDestinationCostDto,
  ) {
    return withoutKeys(
      await this.service.setCost(id, this.userId(req), dto.costPerGbMonthCents),
    );
  }

  @Delete(':id')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  async remove(@Param('id') id: string) {
    await this.service.delete(id);
    return { ok: true };
  }

  // Deleting backups cannot be undone, so it asks for what destroying a
  // cluster asks, which no agent scope carries — not the `cluster:manage` of
  // the record-only delete above.
  @Get(':id/with-data/plan')
  @RequirePermission(IAM_PERMISSION.CLUSTER_DESTROY)
  @ApiOperation({
    summary: 'What deleting this destination with its data would remove',
    description:
      'Read-only. The objects under the destination folder, the backups recorded there, and whether the bucket would go too.',
  })
  async withDataPlan(@Param('id') id: string): Promise<DestinationReleasePlan> {
    return this.destinationRelease.plan(id);
  }

  @Delete(':id/with-data')
  @RequirePermission(IAM_PERMISSION.CLUSTER_DESTROY)
  @InstallationKeys()
  @ApiOperation({
    summary: 'Delete a destination Flui provisioned, with its data',
    description:
      'Deletes the objects under the destination folder, removes the backup policies that write there first, ' +
      'deletes the bucket when Flui created it and nothing else is left in it, then the destination. ' +
      'Refused for a destination Flui did not provision.',
  })
  async removeWithData(
    @Param('id') id: string,
  ): Promise<DestinationReleaseResult> {
    return this.destinationRelease.release(id);
  }
}
