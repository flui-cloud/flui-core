import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import { noteDataAccess } from '../../audit/audit-request';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { actorFromRequest, keyIdOf } from '../../auth/utils/actor.util';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { asksToOpen } from '../core/instance-settings.core';
import {
  CreateStackInstanceDto,
  ListStackInstancesDto,
  PlanStackInstanceDto,
} from '../dto/stack-instance-request.dto';
import {
  CreatedStackInstanceDto,
  StackInstanceDto,
  StackInstancePlanDto,
} from '../dto/stack-instance-response.dto';
import {
  AS_IT_IS,
  instanceDataClause,
  CreateStackInstanceWithDataDto,
  PlanStackInstanceWithDataDto,
  StackInstanceWithDataPlanDto,
} from '../dto/stack-real-data.dto';
import { StackInstanceRequestsService } from '../services/stack-instance-requests.service';
import { instanceRisks, instanceWithDataRisks } from '../dto/stack-risks';

/**
 * The temporary instances of one stack. As on every route of a stack, the
 * permission is asked of the caller anywhere, and in this project by the service.
 */
@ApiTags('Stacks')
@ApiBearerAuth()
@ApiParam({ name: 'projectId', format: 'uuid' })
@ApiParam({ name: 'stackId', format: 'uuid' })
@Controller('projects/:projectId/stacks/:stackId/instances')
export class StackInstancesController {
  constructor(private readonly instances: StackInstanceRequestsService) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'List the temporary instances of a stack',
    description: 'Newest first. Those already removed only when asked for.',
  })
  @ApiResponse({ status: 200, type: [StackInstanceDto] })
  list(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Query() query: ListStackInstancesDto,
    @Req() req: Request,
  ): Promise<StackInstanceDto[]> {
    return this.instances.list(userOf(req), projectId, stackId, {
      includeRemoved: query.includeRemoved === 'true',
    });
  }

  @Post('plan')
  @RequirePermission(IAM_PERMISSION.APP_CREATE)
  @ActionCycle({
    action: 'POST /projects/:projectId/stacks/:stackId/instances/plan',
    outcome: 'returned',
    bind: ['projectId', 'stackId'],
    sentence: 'see what a temporary instance of stack {stackId} would be',
    dryRun: () => true,
    consequence: 'Nothing is made and nothing changes.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'What a temporary instance of a stack would be',
    description:
      'What is copied, shared with the original, made anew, left empty and refused, the values that are missing, and whether the limits and the cluster have room for it. Nothing is made.',
  })
  @ApiResponse({ status: 200, type: StackInstancePlanDto })
  @ApiResponse({
    status: 409,
    description: 'The stack is not saved, or is being released right now',
  })
  plan(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: PlanStackInstanceDto,
    @Req() req: Request,
  ): Promise<StackInstancePlanDto> {
    return this.instances.plan(
      userOf(req),
      projectId,
      stackId,
      dto,
      viaOf(req),
    );
  }

  @Post()
  @RequirePermission(IAM_PERMISSION.APP_CREATE)
  @ActionCycle({
    action: 'POST /projects/:projectId/stacks/:stackId/instances',
    risks: instanceRisks,
    outcome: { watch: 'instance-ready' },
    bind: ['projectId', 'stackId'],
    sentence: 'make temporary instances of stack {stackId}',
    consequence:
      'A copy of the stack starts in a space of its own, without data and with new passwords, and uses room on the cluster until it ends. When whoever asks may copy its data, the queues, topics and streams of the original are made in it, empty. The original does not change, but for the data of what both of them use.',
    everyTime: {
      asks: asksToOpen,
      consequence:
        'A copy of the stack starts in a space of its own, and anybody who has an address of it can open it without a sign-in, until it ends. It is without data and with new passwords, and uses room on the cluster. The original does not change, but for the data of what both of them use.',
    },
  })
  @ApiOperation({
    summary: 'Make a temporary instance of a stack',
    description:
      'Its brokers are set up as those of the original, without messages or passwords, only for whoever may copy the data of the original: `startsWith` in the plan says what each component has. Answers at once; the instance is then prepared, and its `state` says how far it is. With an `originKey` that already has one, that one is given back with `created: false`.',
  })
  @ApiResponse({ status: 201, type: CreatedStackInstanceDto })
  @ApiResponse({
    status: 409,
    description:
      'The stack cannot be copied as it is, a version is not built, a limit is reached or there is no room',
  })
  create(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: CreateStackInstanceDto,
    @Req() req: Request,
  ): Promise<CreatedStackInstanceDto> {
    return this.instances.create(
      userOf(req),
      projectId,
      stackId,
      dto,
      viaOf(req, dto),
      { keyId: keyIdOf(req) },
    );
  }

  @Post('from-production/plan')
  @RequirePermission(IAM_PERMISSION.DATA_COPY)
  @ActionCycle({
    action:
      'POST /projects/:projectId/stacks/:stackId/instances/from-production/plan',
    outcome: 'returned',
    bind: ['projectId', 'stackId'],
    sentence:
      'see what a temporary instance of stack {stackId} with its real data would be',
    dryRun: () => true,
    consequence:
      'The databases of the original are asked how big they are. Nothing is copied and nothing changes.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'What a temporary instance with the data of the original would be',
    description:
      'The same as `plan`, with the databases that would be copied and the room they need, what stays empty, which steps are declared as anonymizing the data, the keys some of it can only be read with, and why it cannot be copied. Nothing is made.',
  })
  @ApiResponse({ status: 200, type: StackInstanceWithDataPlanDto })
  @ApiResponse({
    status: 403,
    description: 'The caller may not read or copy the data of the original',
  })
  async planWithData(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: PlanStackInstanceWithDataDto,
    @Req() req: Request,
  ): Promise<StackInstanceWithDataPlanDto> {
    noteDataAccess(req);
    return this.instances.planWithData(
      userOf(req),
      projectId,
      stackId,
      dto,
      viaOf(req),
    );
  }

  @Post('from-production')
  @RequirePermission(IAM_PERMISSION.DATA_COPY)
  @ActionCycle({
    action:
      'POST /projects/:projectId/stacks/:stackId/instances/from-production',
    risks: instanceWithDataRisks,
    outcome: { watch: 'instance-ready' },
    bind: ['projectId', 'stackId'],
    sentence: 'make a temporary instance of stack {stackId} with its real data',
    clause: instanceDataClause,
    consequence:
      'What people wrote in the databases of the original is copied into another place, where whoever may use the instance can read it. Nothing is written in the original.',
    everyTime: AS_IT_IS,
  })
  @ApiOperation({
    summary: 'Make a temporary instance with the data of the original',
    description:
      'Answers at once. Only the databases of the instance run until the data is copied, prepared by the steps flui.yaml has for `restored`, and checked. If any of that fails, what was copied is removed. The instance never reaches the internet nor what the stack shares.',
  })
  @ApiResponse({ status: 201, type: CreatedStackInstanceDto })
  @ApiResponse({
    status: 403,
    description: 'The caller may not read or copy the data of the original',
  })
  @ApiResponse({
    status: 409,
    description:
      'The data cannot be copied as it is, no step is declared as anonymizing a database and nobody confirmed it, a limit is reached or there is no room',
  })
  createWithData(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: CreateStackInstanceWithDataDto,
    @Req() req: Request,
  ): Promise<CreatedStackInstanceDto> {
    noteDataAccess(req);
    return this.instances.createWithData(userOf(req), projectId, stackId, dto, {
      via: viaOf(req, dto),
      keyId: keyIdOf(req),
    });
  }
}

const viaOf = (req: Request, { via }: Partial<CreateStackInstanceDto> = {}) =>
  actorFromRequest(req as never).kind === 'agent' ? 'mcp' : (via ?? 'api');

const userOf = (req: Request): AuthenticatedUser =>
  req.user as AuthenticatedUser;
