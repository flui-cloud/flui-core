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
import { VulnerabilityFeedService } from './vulnerability-feed.service';

@ApiTags('Security')
@ApiBearerAuth()
@Controller('infrastructure/clusters/:clusterId/inventory')
@RequireSection('infrastructure')
export class SecurityInventoryController {
  constructor(
    private readonly inventory: SecurityInventoryService,
    private readonly feed: VulnerabilityFeedService,
  ) {}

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

  @Get('vulnerabilities')
  @ApiOperation({
    summary: 'Known vulnerabilities in what runs on a cluster',
    description:
      "The inventory matched with the findings Flui publishes for its releases' images: exploited ones first, then by severity. A build the findings do not cover is reported as not assessed, never as clean.",
  })
  @ApiParam({ name: 'clusterId', description: 'Cluster ID' })
  vulnerabilities(@Param('clusterId') clusterId: string) {
    return this.feed.forCluster(clusterId);
  }
}
