import { Body, Controller, Get, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RestoreJobsService } from '../services/restore-jobs.service';
import {
  CreateRestoreJobDto,
  RestorePreviewDto,
} from '../dto/create-restore-job.dto';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import { FROM_TEMPORARY_INSTANCE_ASKS } from '../utils/last-backup.util';
import { OpenToLimitedKey } from '../../iam/decorators/open-to-limited-key.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { DataDoor } from '../../iam/decorators/data-door.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ArtifactAccessService } from '../services/artifact-access.service';
import { personUserIdOf } from '../utils/person-user-id.util';
import { restoreOperation } from '../restore.outcome';

@ApiTags('Backups')
@ApiBearerAuth()
@DataDoor()
@Controller('restore-jobs')
@RequireSection('backup')
export class RestoreJobsController {
  constructor(
    private readonly service: RestoreJobsService,
    private readonly access: ApplicationAccessService,
    private readonly artifactAccess: ArtifactAccessService,
  ) {}

  private userId(req: Request): string {
    return personUserIdOf(req);
  }

  @Post('preview')
  @OpenToLimitedKey()
  async preview(@Req() req: Request, @Body() dto: RestorePreviewDto) {
    await this.artifactAccess.assertReaches(
      req.user as AuthenticatedUser,
      dto.artifactId,
    );
    return this.service.preview(dto);
  }

  @Post()
  @OpenToLimitedKey()
  @RequirePermission(IAM_PERMISSION.APP_CREATE)
  @ActionCycle({
    action: 'POST /restore-jobs',
    sentence: 'restore a backup into a new database',
    consequence:
      'A new database is made of it. Nothing that exists is changed.',
    outcome: { operation: restoreOperation },
    everyTime: FROM_TEMPORARY_INSTANCE_ASKS,
  })
  async create(@Req() req: Request, @Body() dto: CreateRestoreJobDto) {
    await this.access.assertCanCreate(req.user as AuthenticatedUser, {
      clusterId: dto.targetSelector?.newInstall?.clusterId,
    });
    await this.artifactAccess.assertReaches(
      req.user as AuthenticatedUser,
      dto.artifactId,
    );
    return this.service.create(this.userId(req), dto);
  }

  @Get(':id')
  async get(@Req() req: Request, @Param('id') id: string) {
    return this.service.findOwn(this.userId(req), id);
  }

  @Get()
  async list(@Req() req: Request) {
    return this.service.listByUser(this.userId(req));
  }
}
