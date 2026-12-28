import { Body, Controller, Get, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { BackupJobsService } from '../services/backup-jobs.service';
import { CreateBackupJobDto } from '../dto/create-backup-job.dto';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { ArtifactAccessService } from '../services/artifact-access.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { personUserIdOf } from '../utils/person-user-id.util';

@ApiTags('Backups')
@ApiBearerAuth()
@Controller('backup-jobs')
@RequireSection('backup')
export class BackupJobsController {
  constructor(
    private readonly service: BackupJobsService,
    private readonly artifactAccess: ArtifactAccessService,
  ) {}

  private userId(req: Request): string {
    return personUserIdOf(req);
  }

  @Post()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  async create(@Req() req: Request, @Body() dto: CreateBackupJobDto) {
    return this.service.createOnDemand(this.userId(req), dto);
  }

  @Get(':id')
  async get(@Req() req: Request, @Param('id') id: string) {
    const job = await this.service.findById(id);
    const [artifact = null] = await this.artifactAccess.reachable(
      req.user as AuthenticatedUser,
      job.artifact ? [job.artifact] : [],
    );
    return { ...job, artifact };
  }

  /**
   * The runs of one policy. Scoped like the cluster route above rather than an
   * unbounded list: the caller always knows which policy it is asking about.
   */
  @Get('policy/:policyId')
  async listByPolicy(@Param('policyId') policyId: string) {
    return this.service.listByPolicy(policyId);
  }

  @Get('cluster/:clusterId')
  async listByCluster(@Param('clusterId') clusterId: string) {
    return this.service.listByCluster(clusterId);
  }
}
