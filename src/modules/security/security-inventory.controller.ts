import { Controller, Get, Param } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import {
  ClusterInventory,
  SecurityInventoryService,
} from './security-inventory.service';

@ApiTags('Security')
@ApiBearerAuth()
@Controller('infrastructure/clusters/:clusterId/inventory')
@RequireSection('infrastructure')
export class SecurityInventoryController {
  constructor(private readonly inventory: SecurityInventoryService) {}

  @Get()
  @ApiOperation({
    summary: 'What runs on a cluster',
    description:
      'Every container running on the cluster, grouped as platform, system, catalog or customer, with the image it asked for and the digest its node runs. One line per component and build, however many replicas run it.',
  })
  @ApiParam({ name: 'clusterId', description: 'Cluster ID' })
  async get(@Param('clusterId') clusterId: string): Promise<ClusterInventory> {
    return this.inventory.forCluster(clusterId);
  }
}
