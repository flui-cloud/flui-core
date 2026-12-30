import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Request } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BackupArtifactRepository } from '../repositories/backup-artifact.repository';
import { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import { OpenToLimitedKey } from '../../iam/decorators/open-to-limited-key.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { DbPitrService } from '../services/db-pitr.service';
import { DbPitrRestoreDto } from '../dto/db-pitr-restore.dto';
import { DataDoor } from '../../iam/decorators/data-door.decorator';
import {
  PlatformBackupDownload,
  PlatformBackupDownloadService,
} from '../services/platform-backup-download.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ArtifactAccessService } from '../services/artifact-access.service';
import { hasApplicationLimits } from '../../auth/utils/credential-ceiling.util';
import { LastBackupsService } from '../services/last-backups.service';
import {
  FROM_TEMPORARY_INSTANCE_ASKS,
  isUnfinishedLastBackup,
} from '../utils/last-backup.util';
import { personUserIdOf } from '../utils/person-user-id.util';
import { restoreOperation } from '../restore.outcome';

/**
 * One read surface over the ledger, covering every engine: a cluster snapshot,
 * a database's continuous backups and a single volume's copies are the same
 * kind of row and belong in the same list.
 */
@ApiTags('Backups')
@ApiBearerAuth()
@DataDoor()
@Controller('backup-artifacts')
@RequireSection('backup')
export class BackupArtifactsController {
  constructor(
    private readonly artifacts: BackupArtifactRepository,
    private readonly dbPitr: DbPitrService,
    private readonly platformDownload: PlatformBackupDownloadService,
    private readonly access: ApplicationAccessService,
    private readonly artifactAccess: ArtifactAccessService,
    private readonly lastBackups: LastBackupsService,
  ) {}

  @Get('platform/download')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Links to fetch the two objects of a platform backup',
    description:
      'Ten-minute download links for the key bundle and the control-plane dump of one platform backup — the newest one when jobId is omitted. The storage credentials never leave the API; what is fetched is sealed to the operator key and opened with `flui backup platform restore`.',
  })
  platformBackupLinks(
    @Req() req: Request,
    @Query('jobId') jobId?: string,
  ): Promise<PlatformBackupDownload> {
    if (hasApplicationLimits(req.user as AuthenticatedUser)) {
      throw new ForbiddenException(
        'This key is limited to some projects or applications, and a platform backup holds the whole installation.',
      );
    }
    return this.platformDownload.links(jobId || undefined);
  }

  @Get()
  @ApiOperation({
    summary: 'List backup artifacts for one application or one cluster',
  })
  async list(
    @Req() req: Request,
    @Query('applicationId') applicationId?: string,
    @Query('clusterId') clusterId?: string,
  ): Promise<BackupArtifactEntity[]> {
    const user = req.user as AuthenticatedUser;
    let found: BackupArtifactEntity[] = [];
    if (applicationId) {
      found = await this.artifacts.listForApplication(applicationId);
    } else if (clusterId) {
      found = await this.artifacts.listForCluster(clusterId);
    }
    return this.artifactAccess.reachable(
      user,
      found.filter((artifact) => !isUnfinishedLastBackup(artifact)),
    );
  }

  // What deleting the backups of a destination asks for, which no agent scope
  // carries. Not for any other backup: later ones may be built on it.
  @Delete(':id')
  @RequirePermission(IAM_PERMISSION.CLUSTER_DESTROY)
  @ApiOperation({
    summary: 'Delete the last backup of a temporary instance',
    description:
      'Only the backup of a database that Flui made right before removing the temporary instance it was in (`manifestSummary.kind` is `last-backup`). Any other is refused, and so is one a restore is reading. `deleted` is false when the storage did not answer: the backup stays listed, cannot be restored any more, and Flui tries again every hour.',
  })
  async deleteLastBackup(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<{ deleted: boolean; reason: string | null }> {
    await this.artifactAccess.assertReaches(req.user as AuthenticatedUser, id);
    return this.lastBackups.remove(id);
  }

  @Post(':id/restore-database')
  @OpenToLimitedKey()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ActionCycle({
    action: 'POST /backup-artifacts/:id/restore-database',
    bind: ['id'],
    sentence: 'restore backup {id} into a new database',
    consequence:
      'A new database is made of it. Nothing that exists is changed.',
    outcome: { operation: restoreOperation },
    everyTime: FROM_TEMPORARY_INSTANCE_ASKS,
  })
  @ApiOperation({
    summary: 'Restore a database backup into a new database',
    description:
      'Works whether or not the source database still exists. Omit recoveryTargetTime for everything that was archived; the source cluster is used when clusterId is omitted and it still exists.',
  })
  async restoreDatabase(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: DbPitrRestoreDto,
  ) {
    const user = req.user as AuthenticatedUser;
    await this.artifactAccess.assertReaches(user, id);
    return this.dbPitr.restoreArtifact(
      personUserIdOf(req),
      id,
      dto,
      (landing) => this.access.assertCanCreate(user, landing),
    );
  }
}
