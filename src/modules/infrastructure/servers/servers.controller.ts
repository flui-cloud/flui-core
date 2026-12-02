import {
  Controller,
  Get,
  Post,
  Delete,
  Query,
  Param,
  Body,
  ForbiddenException,
  Inject,
  Req,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiQuery,
  ApiParam,
  ApiBody,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { ServersService } from './services/servers.service';
import { ServerResponseDto } from './dto/server-response.dto';
import {
  CreateServerDto,
  CreateServerResponseDto,
} from './dto/create-server.dto';
import {
  DeleteServerDto,
  DeleteServerResponseDto,
} from './dto/delete-server.dto';
import { CloudProvider } from 'src/modules/providers/enums/cloud-provider.enum';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../../iam/interfaces/policy-engine.interface';
import { principalFromUser } from '../../iam/interfaces/iam.types';
import { holdsEverywhere } from '../../iam/utils/holds-everywhere';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ceilingWithholds } from '../../auth/utils/credential-ceiling.util';
import { noteDataAccess } from '../../audit/audit-request';

/**
 * The fields of {@link CreateServerDto} that only Flui's own orchestration may
 * set. A cloud-init script runs as root on the new machine; labels, firewalls
 * and networks decide which cluster and which private network it joins.
 */
const INTERNAL_ONLY_FIELDS = [
  'user_data',
  'uuid',
  'labels',
  'firewalls',
  'diskSizeGb',
  'networks',
  'attachedVolumes',
] as const;

export const SSH_KEYS_NEED_DATA_ACCESS =
  'Adding your own SSH keys to a new server gives a shell on it, which ' +
  'requires the data:access permission. Create the server without ssh_keys, ' +
  'or ask an administrator for data:access.';

function acceptedFromApi(dto: CreateServerDto): CreateServerDto {
  const accepted = Object.assign(new CreateServerDto(), dto);
  for (const field of INTERNAL_ONLY_FIELDS) delete accepted[field];
  return accepted;
}

@ApiTags('Infrastructure - Servers')
@ApiBearerAuth()
@Controller('infrastructure/servers')
@RequireSection('infrastructure')
export class ServersController {
  constructor(
    private readonly serversService: ServersService,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'List servers from cloud providers',
    description:
      'Returns servers from configured cloud providers with optional filtering',
  })
  @ApiQuery({
    name: 'provider',
    enum: CloudProvider,
    required: false,
    description: 'Filter by specific provider',
  })
  @ApiQuery({
    name: 'clusterId',
    required: false,
    description: 'Filter servers by cluster ID',
    example: 'uuid-cluster-id',
  })
  @ApiResponse({
    status: 200,
    description: 'Returns list of servers',
    type: [ServerResponseDto],
  })
  async listServers(
    @Query('provider') provider?: CloudProvider,
    @Query('clusterId') clusterId?: string,
  ): Promise<ServerResponseDto[]> {
    if (provider) {
      return await this.serversService.getServersByProvider(
        provider,
        clusterId,
      );
    }
    return await this.serversService.listServers(clusterId);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get server details by ID',
    description: 'Returns detailed server information from cloud provider',
  })
  @ApiParam({
    name: 'id',
    description: 'Server ID from cloud provider',
    example: '12345678',
  })
  @ApiQuery({
    name: 'provider',
    enum: CloudProvider,
    description: 'Cloud provider to query',
    example: CloudProvider.HETZNER,
  })
  @ApiResponse({
    status: 200,
    description: 'Returns server details',
    type: ServerResponseDto,
  })
  @ApiResponse({ status: 404, description: 'Server not found' })
  async getServerDetails(
    @Param('id') serverId: string,
    @Query('provider') provider: CloudProvider,
  ): Promise<ServerResponseDto> {
    return await this.serversService.getServerById(serverId, provider);
  }

  @Get(':id/console-output')
  // A console buffer can contain far more than a details DTO does (anything
  // the guest printed to its serial line, cloud-init included) — gated the
  // same as delete, not left at the class-level read-only default.
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: "Read the server's serial console output",
    description:
      "Fetches the instance's serial/virtual console via the provider's own " +
      'API — no SSH or network reachability to the guest required. The one ' +
      'diagnostic that can tell "the network is down" apart from "the guest ' +
      'never got this far". Only OVH implements this today.',
  })
  @ApiParam({
    name: 'id',
    description: 'Server ID from cloud provider',
    example: '12345678',
  })
  @ApiQuery({
    name: 'provider',
    enum: CloudProvider,
    description: 'Cloud provider to query',
    example: CloudProvider.OVH,
  })
  @ApiQuery({
    name: 'length',
    type: Number,
    required: false,
    description: 'Number of lines to return from the end of the console buffer',
  })
  @ApiResponse({ status: 200, description: 'Console output as plain text' })
  @ApiResponse({
    status: 501,
    description: 'Console output not supported for this provider',
  })
  async getConsoleOutput(
    @Param('id') serverId: string,
    @Query('provider') provider: CloudProvider,
    @Query('length') length?: number,
  ): Promise<{ output: string }> {
    const output = await this.serversService.getConsoleOutput(
      serverId,
      provider,
      length ? Number(length) : undefined,
    );
    return { output };
  }

  @Post()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Create a new server',
    description: 'Initiates server creation via queue (async operation)',
  })
  @ApiBody({ type: CreateServerDto })
  @ApiResponse({
    status: 202,
    description: 'Server creation initiated',
    type: CreateServerResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid request data' })
  @ApiResponse({
    status: 403,
    description: 'ssh_keys were given without the data:access permission',
  })
  async createServer(
    @Body() dto: CreateServerDto,
    @Req() req: { user?: AuthenticatedUser },
  ): Promise<CreateServerResponseDto> {
    const accepted = acceptedFromApi(dto);
    if (accepted.ssh_keys?.length) await this.assertMayAddKeys(req);
    const operation = await this.serversService.createServer(accepted);
    return {
      operation_id: operation.id,
      status: this.mapStatus(operation.status),
      resource_type: 'server' as const,
      provider: dto.provider,
      estimated_duration: '2-5 minutes',
      created_at: operation.createdAt,
    };
  }

  // The class already declares @RequireSection('infrastructure'); the boolean on
  // top of it was a second, narrower gate nobody had named.
  @Delete(':id')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Delete a server',
    description: 'Initiates server deletion via queue (async operation)',
  })
  @ApiParam({
    name: 'id',
    description: 'Server ID from cloud provider',
    example: '12345678',
  })
  @ApiQuery({
    name: 'provider',
    enum: CloudProvider,
    description: 'Cloud provider name',
    example: CloudProvider.HETZNER,
  })
  @ApiQuery({
    name: 'force',
    type: Boolean,
    required: false,
    description: 'Force deletion even if server is running',
    example: false,
  })
  @ApiResponse({
    status: 202,
    description: 'Server deletion initiated',
    type: DeleteServerResponseDto,
  })
  @ApiResponse({ status: 404, description: 'Server not found' })
  async deleteServer(
    @Param('id') serverId: string,
    @Query('provider') provider: CloudProvider,
    @Query('force') force?: boolean,
  ): Promise<DeleteServerResponseDto> {
    const deleteDto: DeleteServerDto = {
      server_id: serverId,
      provider,
      force: force || false,
    };

    const operation = await this.serversService.deleteServer(deleteDto);
    return {
      operation_id: operation.id,
      status: this.mapStatus(operation.status),
      resource_type: 'server' as const,
      provider: deleteDto.provider,
      resource_id: deleteDto.server_id,
      estimated_duration: '1-3 minutes',
      created_at: operation.createdAt,
    };
  }

  @Get('health/providers')
  @ApiOperation({
    summary: 'Check cloud providers health',
    description: 'Tests connections to all configured cloud providers',
  })
  @ApiResponse({
    status: 200,
    description: 'Returns provider health status',
  })
  async checkProvidersHealth(): Promise<{
    overall: string;
    providers: Array<{
      name: CloudProvider;
      status: string;
      responseTime?: number;
      error?: string;
    }>;
  }> {
    return await this.serversService.checkProvidersHealth();
  }

  private async assertMayAddKeys(req: {
    user?: AuthenticatedUser;
  }): Promise<void> {
    noteDataAccess(req);
    const user = req.user;
    if (
      !user ||
      ceilingWithholds(user, IAM_PERMISSION.DATA_ACCESS) ||
      !(await holdsEverywhere(
        this.policy,
        principalFromUser(user),
        IAM_PERMISSION.DATA_ACCESS,
      ))
    ) {
      throw new ForbiddenException(SSH_KEYS_NEED_DATA_ACCESS);
    }
  }

  private mapStatus(
    status: string,
  ): 'pending' | 'running' | 'completed' | 'failed' {
    switch (status) {
      case 'PENDING':
        return 'pending';
      case 'IN_PROGRESS':
        return 'running';
      case 'COMPLETED':
        return 'completed';
      case 'FAILED':
        return 'failed';
      default:
        return 'pending';
    }
  }
}
