import {
  Patch,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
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
import { DestinationForgetService } from '../services/destination-forget.service';
import {
  DestinationForgetPlan,
  DestinationForgetResult,
} from '../utils/destination-forget.util';
import { KeptDestinationsService } from '../services/kept-destinations.service';
import { KeptDestination } from '../utils/kept-destination.util';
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
    private readonly forgetting: DestinationForgetService,
    private readonly kept: KeptDestinationsService,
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

  @Get('kept')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary: 'The storages removed from Flui whose backups it still remembers',
    description:
      'Connecting one of them again, with the same endpoint, bucket and folder, brings its backups back with the password that opens them.',
  })
  listKept(@Req() req: Request): Promise<KeptDestination[]> {
    return this.kept.list(this.userId(req));
  }

  @Delete('kept/:id')
  @RequirePermission(IAM_PERMISSION.CLUSTER_DESTROY)
  @ApiOperation({
    summary: 'Delete what Flui remembers of a storage it was told to forget',
    description:
      'The password of its backups is deleted with the list of them. The files stay, and can never be opened again.',
  })
  async deleteKept(@Param('id') id: string) {
    await this.kept.delete(id);
    return { ok: true };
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

  // The files stay, but Flui can restore none of them until it is connected
  // again, and never if it is for good, so it asks for what deleting them asks.
  @Get(':id/forget/plan')
  @RequirePermission(IAM_PERMISSION.CLUSTER_DESTROY)
  @ApiOperation({
    summary: 'What removing this destination from Flui would leave behind',
    description:
      'Read-only, and it does not contact the storage. How many backups could not be restored until the storage is connected again, how they are encrypted, what still uses the destination, and whether the backup of Flui itself works.',
  })
  async forgetPlan(@Param('id') id: string): Promise<DestinationForgetPlan> {
    return this.forgetting.plan(id);
  }

  @Delete(':id/forget')
  @RequirePermission(IAM_PERMISSION.CLUSTER_DESTROY)
  @ApiOperation({
    summary: 'Remove a destination from Flui and leave its files',
    description:
      'Removes the destination. No file is deleted and the storage is not contacted, so it works for a bucket or key that no longer exists. ' +
      'The password and the list of its backups are kept aside and come back when the same storage is connected again; with forGood they are deleted too, and the files can never be opened again. ' +
      'Refused while a schedule, a backup or a restore uses it, and for storage Flui created.',
  })
  @ApiQuery({ name: 'forGood', required: false, type: Boolean })
  async forget(
    @Param('id') id: string,
    @Query('forGood') forGood?: string,
  ): Promise<DestinationForgetResult> {
    return this.forgetting.forget(id, forGood === 'true');
  }
}
