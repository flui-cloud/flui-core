import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { ClusterDeletionPreviewDto } from '../dto/cluster-instances.dto';
import { namedInstance } from '../removal/removal-errors';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';

@ApiTags('Clusters')
@ApiBearerAuth()
@Controller('infrastructure/clusters')
export class ClusterInstancesController {
  constructor(private readonly instances: StackInstancesRepository) {}

  @Get(':id/deletion-preview')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_DESTROY)
  @ApiOperation({
    summary: 'What deleting a cluster takes along',
    description:
      'The temporary instances that run on it. They are lost with the cluster, whichever stack they came from.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 200, type: ClusterDeletionPreviewDto })
  async preview(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ClusterDeletionPreviewDto> {
    const standing = await this.instances.standing({ clusterId: id });
    return { temporaryInstances: standing.map(namedInstance) };
  }
}
