import { Controller, Get, ParseUUIDPipe, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { LeftoversService } from './leftovers.service';
import { LeftoversDto } from './leftovers.dto';

@ApiTags('Infrastructure - Clusters')
@ApiBearerAuth()
@Controller('infrastructure/leftovers')
export class LeftoversController {
  constructor(private readonly leftovers: LeftoversService) {}

  @Get()
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary:
      'What deleted applications, projects, copies and installs left behind',
    description:
      'Parts of deleted applications still on a cluster, spaces of deleted ' +
      'projects and of finished copies, databases created for a deleted ' +
      'application that nothing else uses, installs recorded as removed ' +
      'whose applications are still active, and removals an earlier version ' +
      'left open. Read-only: nothing is ever removed. A cluster that does ' +
      'not answer comes back with `verified: false`, which does not mean ' +
      'clean. Volumes with no owner are listed by ' +
      '`GET /infrastructure/clusters/:id/storage/orphaned-claims`.',
  })
  @ApiQuery({
    name: 'clusterId',
    required: false,
    description: 'Only this cluster. All of them when omitted.',
  })
  @ApiResponse({ status: 200, type: LeftoversDto })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async list(
    @Query('clusterId', new ParseUUIDPipe({ optional: true }))
    clusterId?: string,
  ): Promise<LeftoversDto> {
    return this.leftovers.list(clusterId);
  }
}
