import {
  Controller,
  Get,
  HttpCode,
  ParseUUIDPipe,
  Post,
  Query,
  Sse,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Observable } from 'rxjs';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import {
  NetworkLiveMessageDto,
  NetworkLiveStateDto,
  NetworkSampleDto,
  NetworkSpeedDto,
} from '../dto/network-speed.dto';
import { NetworkHistoryService } from '../services/network-history.service';
import { NetworkLiveService } from '../services/network-live.service';
import {
  CLUSTERS_SCOPE,
  NetworkPlacesService,
} from '../services/network-places.service';
import { linksOf } from '../utils/live-measure.core';

const OF_CLUSTER = {
  name: 'cluster',
  required: false,
  description:
    'A cluster, to measure between its servers. Without it, between clusters.',
};
const clusterId = new ParseUUIDPipe({ optional: true });

@ApiTags('Infrastructure - Network speed')
@ApiBearerAuth()
@Controller('infrastructure/network-speed')
@RequireSection('clusters')
@RequirePermission(IAM_PERMISSION.CLUSTER_READ)
export class NetworkSpeedController {
  constructor(
    private readonly places: NetworkPlacesService,
    private readonly live: NetworkLiveService,
    private readonly history: NetworkHistoryService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'The links between clusters, or between the servers of one',
  })
  @ApiQuery(OF_CLUSTER)
  @ApiResponse({ status: 200, type: NetworkSpeedDto })
  async read(
    @Query('cluster', clusterId) cluster?: string,
  ): Promise<NetworkSpeedDto> {
    const scope = cluster ?? CLUSTERS_SCOPE;
    const [{ places, left }, live] = await Promise.all([
      this.places.read(scope),
      this.live.state(scope),
    ]);
    return {
      places: places.map(({ address, ...place }) => ({
        id: place.id,
        name: place.name,
        provider: place.provider,
        region: place.region,
        running: place.running,
        reachable: address !== null,
      })),
      links: linksOf(places),
      left,
      live,
    };
  }

  @Get('history')
  @ApiOperation({
    summary: 'The last 24 hours, measured every quarter of an hour',
  })
  @ApiQuery(OF_CLUSTER)
  @ApiResponse({ status: 200, type: [NetworkSampleDto] })
  async past(
    @Query('cluster', clusterId) cluster?: string,
  ): Promise<NetworkSampleDto[]> {
    const read = await this.history.read(cluster ?? CLUSTERS_SCOPE);
    return read.map(({ link, at, ms, spread, sent, lost }) => ({
      link,
      at,
      ms,
      spread,
      sent,
      lost,
    }));
  }

  @Post('live')
  @HttpCode(200)
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Start measuring how long an answer takes on every link',
    description:
      'Lasts ten minutes at most, one connection every two seconds on each link, in turns of a minute. ' +
      'The next turn runs only if somebody asks for it with `live/renew`. Starting while it is under way joins it without making it longer.',
  })
  @ApiQuery(OF_CLUSTER)
  @ApiResponse({ status: 200, type: NetworkLiveStateDto })
  start(
    @Query('cluster', clusterId) cluster?: string,
  ): Promise<NetworkLiveStateDto> {
    return this.live.start(cluster ?? CLUSTERS_SCOPE);
  }

  @Post('live/renew')
  @HttpCode(200)
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Ask for the next turn, while somebody is looking',
    description:
      '`until` is null once the ten minutes are over: nothing starts again without a new `live`.',
  })
  @ApiQuery(OF_CLUSTER)
  @ApiResponse({ status: 200, type: NetworkLiveStateDto })
  renew(
    @Query('cluster', clusterId) cluster?: string,
  ): Promise<NetworkLiveStateDto> {
    return this.live.renew(cluster ?? CLUSTERS_SCOPE);
  }

  @Sse('live')
  @ApiOperation({
    summary: 'The measures as they are made (Server-Sent Events)',
    description:
      'Only reads: it neither starts nor prolongs measuring. Ends with `over`; a heartbeat comes every 15 seconds.',
  })
  @ApiQuery(OF_CLUSTER)
  @ApiResponse({ status: 200, type: NetworkLiveMessageDto })
  watch(
    @Query('cluster', clusterId) cluster?: string,
  ): Observable<NetworkLiveMessageDto> {
    return this.live.watch(cluster ?? CLUSTERS_SCOPE);
  }
}
