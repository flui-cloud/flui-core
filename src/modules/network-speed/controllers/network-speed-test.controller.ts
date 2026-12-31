import {
  Body,
  Controller,
  Get,
  HttpCode,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import {
  NetworkSpeedTestDto,
  NetworkSpeedTestsDto,
  StartNetworkSpeedTestDto,
} from '../dto/network-speed-test.dto';
import { NetworkSpeedTestEntity } from '../entities/network-speed-test.entity';
import { CLUSTERS_SCOPE } from '../services/network-places.service';
import { SpeedTestService } from '../services/speed-test.service';

const OF_CLUSTER = {
  name: 'cluster',
  required: false,
  description:
    'A cluster, for its servers. Without it, for the links between clusters.',
};
const clusterId = new ParseUUIDPipe({ optional: true });

@ApiTags('Infrastructure - Network speed')
@ApiBearerAuth()
@Controller('infrastructure/network-speed/tests')
@RequireSection('clusters')
@RequirePermission(IAM_PERMISSION.CLUSTER_READ)
export class NetworkSpeedTestController {
  constructor(private readonly tests: SpeedTestService) {}

  @Get()
  @ApiOperation({
    summary: 'The speed test under way and the last one of each link',
  })
  @ApiQuery(OF_CLUSTER)
  @ApiResponse({ status: 200, type: NetworkSpeedTestsDto })
  async read(
    @Query('cluster', clusterId) cluster?: string,
  ): Promise<NetworkSpeedTestsDto> {
    const read = await this.tests.read(cluster ?? CLUSTERS_SCOPE);
    return {
      running: read.running ? shown(read.running) : null,
      last: read.last.map(shown),
      leftToday: read.leftToday,
      waitMs: read.waitMs,
    };
  }

  @Post()
  @HttpCode(202)
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Test how much a link carries, one way and then the other',
    description:
      'Moves 100 MB each way, or what fits in eight seconds. One test at a time, a minute of pause after it, twenty in 24 hours. ' +
      'The provider may charge for what is moved.',
  })
  @ApiQuery(OF_CLUSTER)
  @ApiResponse({ status: 202, type: NetworkSpeedTestDto })
  async start(
    @Body() body: StartNetworkSpeedTestDto,
    @Query('cluster', clusterId) cluster?: string,
  ): Promise<NetworkSpeedTestDto> {
    return shown(await this.tests.start(cluster ?? CLUSTERS_SCOPE, body.link));
  }
}

function shown(test: NetworkSpeedTestEntity): NetworkSpeedTestDto {
  const { id, link, startedAt, endedAt, forth, back, problem } = test;
  return {
    id,
    link,
    startedAt,
    endedAt,
    forth: forth ?? null,
    back: back ?? null,
    problem: problem ?? null,
  };
}
