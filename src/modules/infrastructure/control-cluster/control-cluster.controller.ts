import { Controller, Get, NotFoundException } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiTags,
  ApiOperation,
  ApiResponse,
} from '@nestjs/swagger';
import { ControlClusterService } from './control-cluster.service';
import { ClusterResponseDto } from '../clusters/dto/cluster-response.dto';
import { ClusterMapperService } from '../clusters/services/cluster-mapper.service';
import { ObservabilityEndpointsDto } from './dto/observability-endpoints.dto';
import { RequireSection } from '../../iam/decorators/require-section.decorator';

/**
 * Controller for managing control cluster operations
 * Provides endpoints to retrieve control cluster info and observability endpoints
 */
@ApiTags('Control Cluster')
@ApiBearerAuth()
@Controller('control-cluster')
@RequireSection('infrastructure')
export class ControlClusterController {
  constructor(
    private readonly controlClusterService: ControlClusterService,
    private readonly clusterMapperService: ClusterMapperService,
  ) {}

  /**
   * Get control cluster information
   * Returns the current control cluster details including status and configuration
   */
  @Get()
  @ApiOperation({
    summary: 'Get control cluster info',
    description:
      'Returns the control cluster details including endpoints, status, and configuration. ' +
      'This endpoint is used to check if an control cluster exists and retrieve its information.',
  })
  @ApiResponse({
    status: 200,
    description: 'Control cluster found',
    type: ClusterResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No control cluster exists',
  })
  async getControlCluster(): Promise<ClusterResponseDto> {
    const cluster = await this.controlClusterService.getControlCluster();

    if (!cluster) {
      throw new NotFoundException(
        'No control cluster exists. Create one first using POST /api/v1/control-cluster',
      );
    }

    return this.clusterMapperService.mapToDto(cluster);
  }

  /**
   * Get observability service endpoints
   * Returns URLs for Prometheus, Loki, and other services
   */
  @Get('endpoints')
  @ApiOperation({
    summary: 'Get observability service endpoints',
    description:
      'Returns the URLs for all observability services (Prometheus, Loki, PostgreSQL, Redis). ' +
      'These endpoints are used by workload clusters to send metrics and logs to the control cluster.',
  })
  @ApiResponse({
    status: 200,
    description: 'Observability endpoints retrieved successfully',
    type: ObservabilityEndpointsDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No control cluster exists or endpoints not available',
  })
  async getEndpoints(): Promise<ObservabilityEndpointsDto> {
    const cluster = await this.controlClusterService.getControlCluster();

    if (!cluster) {
      throw new NotFoundException(
        'No control cluster exists. Create one first using POST /api/v1/control-cluster',
      );
    }

    // Try to get endpoints from cluster metadata first (faster)
    if (cluster.metadata?.observabilityStack?.endpoints) {
      const endpoints = cluster.metadata.observabilityStack.endpoints;
      return {
        prometheus: endpoints.prometheus,
        loki: endpoints.loki,
        postgres: endpoints.postgres,
        redis: endpoints.redis,
        fluiApi: endpoints.fluiApi,
      };
    }

    // If not in metadata, query Kubernetes (slower but more accurate)
    try {
      const endpoints =
        await this.controlClusterService.getObservabilityEndpoints(cluster.id);
      return {
        prometheus: endpoints.prometheus,
        loki: endpoints.loki,
        postgres: endpoints.postgres,
        redis: endpoints.redis,
        fluiApi: endpoints.fluiApi,
      };
    } catch {
      throw new NotFoundException(
        `Control cluster exists but endpoints are not available. ` +
          `Cluster may not be ready yet. Current status: ${cluster.status}`,
      );
    }
  }
}
