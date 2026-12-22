import {
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Request, Response as ExpressResponse } from 'express';
import {
  ApiBearerAuth,
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiParam,
  ApiQuery,
} from '@nestjs/swagger';
import { InfrastructureOperationsService } from './infrastructure-operations.service';
import { InfrastructureOperationEntity } from '../servers/entities/infrastructure-operations.entity';
import { InstallLogService } from './services/install-log.service';
import { InstallStep } from './helpers/install-step.helper';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../../iam/interfaces/policy-engine.interface';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { mayReadOperation } from './helpers/operation-ownership.helper';
import { InstallLogChunkDto } from './dto/install-log-chunk.dto';
import {
  INSTALL_LOG_CHUNK_CHARS,
  installLogChunk,
  parseLogCursor,
} from './helpers/install-log-chunk.helper';

@ApiTags('Infrastructure - Operations')
@ApiBearerAuth()
@Controller('infrastructure/operations')
@RequireSection('infrastructure')
export class InfrastructureOperationsController {
  constructor(
    private readonly operationsService: InfrastructureOperationsService,
    private readonly installLogService: InstallLogService,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
  ) {}

  @Get(':operationId')
  // `app:read` and not `cluster:read`: the handler already answers 404 for an
  // operation that is not the caller's, a sandbox guest is shown its own
  // operations for real, and a guest holds no cluster permission at all. It is
  // here so the credential ceiling can see the route, which it does only
  // through `@RequirePermission` and `@AppAction`.
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'Get infrastructure operation status',
    description:
      'Returns status and progress of an infrastructure operation you started ' +
      '(servers, clusters, deploys). Operators who hold the infrastructure ' +
      'section at its full level see every operation on the instance.',
  })
  @ApiParam({
    name: 'operationId',
    description: 'Operation ID returned from create/delete operations',
    example: 'uuid-operation-id',
  })
  @ApiResponse({
    status: 200,
    description: 'Returns operation details',
    type: InfrastructureOperationEntity,
  })
  @ApiResponse({ status: 404, description: 'Operation not found' })
  async getOperationStatus(
    @Param('operationId') operationId: string,
    @Req() req: Request,
  ): Promise<InfrastructureOperationEntity & { installStep?: InstallStep }> {
    const operation =
      await this.operationsService.getOperationDetails(operationId);
    const user = req.user as AuthenticatedUser | undefined;
    if (await this.mayRead(operation, user)) {
      const installStep = await this.installLogService.lastStep(operationId);
      return installStep
        ? Object.assign(operation, { installStep })
        : operation;
    }
    // The same 404 a missing id gets: an operation that is not yours must not
    // be distinguishable from one that does not exist.
    throw new NotFoundException(`Operation ${operationId} not found`);
  }

  @Get(':operationId/log')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'Download the captured install log for an operation',
    description:
      'Bootstrap output captured while a new node came up — a master until it ' +
      'wrote its kubeconfig, a single added worker until it joined — as plain ' +
      'text, available live and after completion or failure. 404 if the ' +
      'operation never reached the tailing window (predates this feature, or ' +
      'added several workers at once, whose logs are not captured).',
  })
  @ApiParam({ name: 'operationId', description: 'Operation ID' })
  @ApiResponse({ status: 200, description: 'Plain-text install log' })
  @ApiResponse({ status: 404, description: 'Operation or log not found' })
  async downloadLog(
    @Param('operationId') operationId: string,
    @Req() req: Request,
    @Res() res: ExpressResponse,
  ): Promise<void> {
    const operation =
      await this.operationsService.getOperationDetails(operationId);
    const user = req.user as AuthenticatedUser | undefined;
    if (!(await this.mayRead(operation, user))) {
      throw new NotFoundException(`Operation ${operationId} not found`);
    }
    const log = await this.installLogService.getFullLog(operationId);
    if (!log) {
      throw new NotFoundException(
        `No install log captured for operation ${operationId}`,
      );
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="install-${operationId}.log"`,
    );
    res.send(log.content);
  }

  @Get(':operationId/log/chunk')
  // `cluster:read`, unlike the download: this is what an agent follows through
  // `infrastructure:look`, whose scope carries `cluster:read` and not `app:read`.
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary: "Read a node's install log from a cursor onwards",
    description:
      'The same captured log as the download, read a piece at a time so it ' +
      'can be followed while the node installs: send `since=0` first, then ' +
      'the `next` of each answer. `more` says another piece is already ' +
      'waiting; `done` says the operation has finished and the end was ' +
      'reached. An operation with nothing captured answers with an empty ' +
      'piece and a `note` saying why, not with an error.',
  })
  @ApiParam({ name: 'operationId', description: 'Operation ID' })
  @ApiQuery({
    name: 'since',
    required: false,
    description: 'Cursor: the `next` of the previous read, 0 to start.',
  })
  @ApiResponse({ status: 200, type: InstallLogChunkDto })
  @ApiResponse({ status: 400, description: '`since` is not a valid cursor' })
  @ApiResponse({ status: 404, description: 'Operation not found' })
  async readLogChunk(
    @Param('operationId') operationId: string,
    @Query('since') sinceRaw: string | undefined,
    @Req() req: Request,
  ): Promise<InstallLogChunkDto> {
    const since = parseLogCursor(sinceRaw);
    const operation =
      await this.operationsService.getOperationDetails(operationId);
    const user = req.user as AuthenticatedUser | undefined;
    if (!(await this.mayRead(operation, user))) {
      throw new NotFoundException(`Operation ${operationId} not found`);
    }
    const slice = await this.installLogService.readSlice(
      operationId,
      since,
      INSTALL_LOG_CHUNK_CHARS,
    );
    return installLogChunk(operation, slice, since);
  }

  @Post(':operationId/cancel')
  // The same permission and the same ownership rule as reading it: whoever may
  // watch an operation may ask it to stop. It is not a destructive verb — it
  // asks the work to end between two consistent steps rather than removing
  // anything.
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'Ask a running operation to stop',
    description:
      'Records the request; the operation ends at its next step boundary and ' +
      'never mid-step, because a provisioning cut in half leaves paid-for ' +
      'resources orphaned. Already-finished operations are left alone.',
  })
  @ApiParam({ name: 'operationId', description: 'Operation ID' })
  @ApiResponse({ status: 201, description: 'Cancellation requested' })
  @ApiResponse({ status: 404, description: 'Operation not found' })
  async cancelOperation(
    @Param('operationId') operationId: string,
    @Req() req: Request,
  ) {
    const operation =
      await this.operationsService.getOperationDetails(operationId);
    const user = req.user as AuthenticatedUser | undefined;
    if (!(await this.mayRead(operation, user))) {
      throw new NotFoundException(`Operation ${operationId} not found`);
    }
    return this.operationsService.requestCancellation(operationId);
  }

  /** The rule itself lives next to the WebSocket door that asks it too. */
  private mayRead(
    operation: InfrastructureOperationEntity,
    user: AuthenticatedUser | undefined,
  ): Promise<boolean> {
    return mayReadOperation(this.policy, operation, user);
  }
}
