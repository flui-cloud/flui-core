import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import { noteDataAccess } from '../../audit/audit-request';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { keyIdOf } from '../../auth/utils/actor.util';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import {
  CloneStackDto,
  CloneWithDataDto,
  PlanCloneWithDataDto,
  RetryStackCloneDto,
  StackCloneDto,
  StackClonePlanDto,
  StackCloneWithDataPlanDto,
  cloneClause,
  cloneWithDataClause,
} from '../dto/stack-clone.dto';
import {
  AS_IT_IS,
  PlanRecreateWithDataDto,
  RealDataPlanDto,
  RecreateWithDataDto,
  dataAgainClause,
  realDataAskOf,
} from '../dto/stack-real-data.dto';
import { vouchesForData } from '../dto/stack-instance-request.dto';
import { StackClonesService } from '../services/stack-clones.service';
import {
  cloneRisks,
  cloneWithDataRisks,
  copyDataAgainRisks,
  giveUpCloneRisks,
  retryCloneRisks,
} from '../dto/stack-risks';

const CLONED_AS_IT_IS = {
  ...AS_IT_IS,
  consequence: `${AS_IT_IS.consequence} Nothing keeps the copy apart: once it runs it can send email, take payments and call other services with that data.`,
};

/**
 * Permanent copies of a stack. `clone` is asked of the original, `cloning` of
 * the new stack while it is being made.
 */
@ApiTags('Stacks')
@ApiBearerAuth()
@ApiParam({ name: 'projectId', format: 'uuid' })
@ApiParam({ name: 'stackId', format: 'uuid' })
@Controller('projects/:projectId/stacks/:stackId')
export class StackClonesController {
  constructor(private readonly clones: StackClonesService) {}

  @Post('clone/plan')
  @RequirePermission(IAM_PERMISSION.APP_CREATE)
  @ActionCycle({
    action: 'POST /projects/:projectId/stacks/:stackId/clone/plan',
    outcome: 'returned',
    bind: ['projectId', 'stackId'],
    sentence: 'see what a permanent copy of stack {stackId} would be',
    dryRun: () => true,
    consequence: 'Nothing is made and nothing changes.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'What a permanent copy of a stack would be',
    description:
      'What is copied, shared with the original, made anew, left empty and refused, where it goes, whether anything separates it from the original, and whether there is room. Nothing is made.',
  })
  @ApiResponse({ status: 200, type: StackClonePlanDto })
  @ApiResponse({
    status: 403,
    description: 'Not allowed to create applications where the copy would go',
  })
  @ApiResponse({
    status: 409,
    description: 'The stack is not saved, or is being released right now',
  })
  plan(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: CloneStackDto,
    @Req() req: Request,
  ): Promise<StackClonePlanDto> {
    return this.clones.plan(userOf(req), projectId, stackId, dto);
  }

  @Post('clone')
  @RequirePermission(IAM_PERMISSION.APP_CREATE)
  @ActionCycle({
    action: 'POST /projects/:projectId/stacks/:stackId/clone',
    risks: cloneRisks,
    outcome: { watch: 'copy-made' },
    bind: ['projectId', 'stackId'],
    sentence: 'make permanent copies of stack {stackId}',
    clause: cloneClause,
    everyTime: { asks: () => true },
    consequence:
      'New applications start and stay, without data and with new passwords, and use room on the cluster from now on. The original does not change, but for the data of what both of them use.',
  })
  @ApiOperation({
    summary: 'Make a permanent copy of a stack',
    description:
      'A stack of its own, in the same project or another one, on the same cluster or another one: without data, with new passwords, automatic releases off and scheduled jobs off. Answers at once; the applications are then started one after the other.',
  })
  @ApiResponse({ status: 201, type: StackCloneDto })
  @ApiResponse({
    status: 403,
    description: 'Not allowed to create applications where the copy would go',
  })
  @ApiResponse({
    status: 409,
    description:
      'The stack cannot be copied as it is, its name is taken, a version is not built or there is no room',
  })
  create(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: CloneStackDto,
    @Req() req: Request,
  ): Promise<StackCloneDto> {
    return this.clones.create(userOf(req), projectId, stackId, dto);
  }

  @Post('clone/from-production/plan')
  @RequirePermission(IAM_PERMISSION.DATA_COPY)
  @ActionCycle({
    action:
      'POST /projects/:projectId/stacks/:stackId/clone/from-production/plan',
    outcome: 'returned',
    bind: ['projectId', 'stackId'],
    sentence:
      'see what a permanent copy of stack {stackId} with its real data would be',
    dryRun: () => true,
    consequence:
      'The databases of the original are asked how big they are. Nothing is copied and nothing changes.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'What a permanent copy with the data of the original would be',
    description:
      'The same as `clone/plan`, with the databases that would be copied and the room they need, what stays empty, which steps are declared as anonymizing the data, the keys some of it can only be read with, and why it cannot be copied. Nothing is made.',
  })
  @ApiResponse({ status: 200, type: StackCloneWithDataPlanDto })
  @ApiResponse({
    status: 403,
    description:
      'The caller may not read or copy the data of the original, or not create applications where the copy would go',
  })
  async planWithData(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: PlanCloneWithDataDto,
    @Req() req: Request,
  ): Promise<StackCloneWithDataPlanDto> {
    noteDataAccess(req);
    return this.clones.planWithData(userOf(req), projectId, stackId, dto);
  }

  @Post('clone/from-production')
  @RequirePermission(IAM_PERMISSION.DATA_COPY)
  @ActionCycle({
    action: 'POST /projects/:projectId/stacks/:stackId/clone/from-production',
    risks: cloneWithDataRisks,
    outcome: { watch: 'copy-made' },
    bind: ['projectId', 'stackId'],
    sentence: 'make a permanent copy of stack {stackId} with its real data',
    clause: cloneWithDataClause,
    consequence:
      'What people wrote in the databases of the original is copied into new applications that stay, where whoever may use them can read it. Nothing keeps the copy apart: once it runs it can send email, take payments and call other services with that data. Nothing is written in the original.',
    everyTime: CLONED_AS_IT_IS,
  })
  @ApiOperation({
    summary: 'Make a permanent copy with the data of the original',
    description:
      'In the same project or another one, on the same cluster or another one, where the data comes from a backup only. Answers at once. Only the databases of the copy run until the data is copied, prepared by the steps flui.yaml has for `restored`, and checked; its applications start after that. If any of it fails, what was copied is removed. Unlike a temporary instance, the copy is an ordinary stack once it runs: its network is that of its project.',
  })
  @ApiResponse({ status: 201, type: StackCloneDto })
  @ApiResponse({
    status: 403,
    description:
      'The caller may not read or copy the data of the original, or not create applications where the copy would go',
  })
  @ApiResponse({
    status: 409,
    description:
      'The data cannot be copied as it is, no step is declared as anonymizing a database and nobody confirmed it, the name is taken or there is no room',
  })
  async createWithData(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: CloneWithDataDto,
    @Req() req: Request,
  ): Promise<StackCloneDto> {
    noteDataAccess(req);
    return this.clones.create(
      userOf(req),
      projectId,
      stackId,
      dto,
      realDataAskOf(dto, keyIdOf(req)),
    );
  }

  @Get('cloning')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'How far a permanent copy is',
    description:
      'Asked of the new stack. `state` is null once the copy is done; one that was given up is not found any more once everything it made is gone.',
  })
  @ApiResponse({ status: 200, type: StackCloneDto })
  progress(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId', ParseUUIDPipe) stackId: string,
    @Req() req: Request,
  ): Promise<StackCloneDto> {
    return this.clones.progress(userOf(req), projectId, stackId);
  }

  @Post('cloning/retry')
  @RequirePermission(IAM_PERMISSION.APP_DEPLOY)
  @ActionCycle({
    action: 'POST /projects/:projectId/stacks/:stackId/cloning/retry',
    risks: retryCloneRisks,
    outcome: { watch: 'copy-made' },
    bind: ['projectId', 'stackId'],
    sentence: 'go on making stack {stackId}, a permanent copy that stopped',
    consequence: 'What stopped is started again, on the data the copy has now.',
    everyTime: {
      asks: vouchesForData,
      consequence:
        'You say that the data of the copy is good after a release that may have left it half changed. Flui starts on it again, and cannot check it for you.',
    },
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Go on making a permanent copy that stopped',
    description:
      'For one that failed, or that needs a check of its data: the second only with `dataChecked`.',
  })
  @ApiBody({ type: RetryStackCloneDto, required: false })
  @ApiResponse({ status: 200, type: StackCloneDto })
  @ApiResponse({
    status: 409,
    description:
      'It did not stop, its data needs a check, or there is no room for it now',
  })
  retry(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId', ParseUUIDPipe) stackId: string,
    @Req() req: Request,
    @Body() dto?: RetryStackCloneDto,
  ): Promise<StackCloneDto> {
    return this.clones.retry(
      userOf(req),
      projectId,
      stackId,
      dto?.dataChecked === true,
    );
  }

  @Post('cloning/retry-from-production/plan')
  @RequirePermission(IAM_PERMISSION.DATA_COPY)
  @ActionCycle({
    action:
      'POST /projects/:projectId/stacks/:stackId/cloning/retry-from-production/plan',
    outcome: 'returned',
    bind: ['projectId', 'stackId'],
    sentence:
      'see what copying the real data of the original again into stack {stackId} would be',
    dryRun: () => true,
    consequence:
      'The databases of the original are asked how big they are. Nothing is copied and nothing changes.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'What copying the data of the original again into a copy that stopped would be',
    description:
      'For a permanent copy whose `copiesDataAgain` is true. The databases as they are now, which steps are declared as anonymizing them, and why they cannot be copied. Nothing changes.',
  })
  @ApiBody({ type: PlanRecreateWithDataDto, required: false })
  @ApiResponse({ status: 200, type: RealDataPlanDto })
  @ApiResponse({
    status: 403,
    description: 'The caller may not read or copy the data of the original',
  })
  @ApiResponse({
    status: 409,
    description: 'It did not stop, or it has the data already',
  })
  async planDataAgain(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId', ParseUUIDPipe) stackId: string,
    @Req() req: Request,
    @Body() dto?: PlanRecreateWithDataDto,
  ): Promise<RealDataPlanDto> {
    noteDataAccess(req);
    return this.clones.planDataAgain(
      userOf(req),
      projectId,
      stackId,
      realDataAskOf(dto ?? {}),
    );
  }

  @Post('cloning/retry-from-production')
  @RequirePermission(IAM_PERMISSION.DATA_COPY)
  @ActionCycle({
    action:
      'POST /projects/:projectId/stacks/:stackId/cloning/retry-from-production',
    risks: copyDataAgainRisks,
    outcome: { watch: 'copy-made' },
    bind: ['projectId', 'stackId'],
    sentence:
      'copy the real data of the original again into stack {stackId}, a permanent copy that stopped',
    clause: dataAgainClause,
    consequence:
      'What people wrote in the databases of the original is copied into the applications of the copy, where whoever may use them can read it. What the copy has now is thrown away. Nothing is written in the original.',
    everyTime: CLONED_AS_IT_IS,
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Copy the data of the original again into a copy that stopped',
    description:
      'For a permanent copy whose `copiesDataAgain` is true. It is asked as the first time, by whoever asks now. The keys taken along were settled when the copy was made.',
  })
  @ApiResponse({ status: 200, type: StackCloneDto })
  @ApiResponse({
    status: 403,
    description: 'The caller may not read or copy the data of the original',
  })
  @ApiResponse({
    status: 409,
    description:
      'It did not stop, it has the data already, or the data cannot be copied as it is now',
  })
  async copyDataAgain(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId', ParseUUIDPipe) stackId: string,
    @Body() dto: RecreateWithDataDto,
    @Req() req: Request,
  ): Promise<StackCloneDto> {
    noteDataAccess(req);
    return this.clones.copyDataAgain(
      userOf(req),
      projectId,
      stackId,
      realDataAskOf(dto, keyIdOf(req)),
    );
  }

  @Delete('cloning')
  @RequirePermission(IAM_PERMISSION.APP_DELETE)
  @ActionCycle({
    action: 'DELETE /projects/:projectId/stacks/:stackId/cloning',
    risks: giveUpCloneRisks,
    outcome: { watch: 'copy-gone' },
    bind: ['projectId', 'stackId'],
    sentence: 'give up stack {stackId}, a permanent copy not finished yet',
    consequence:
      'Every application, database and volume made for this copy is deleted, with whatever was written in it since. The original does not change.',
  })
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Give up a permanent copy that is not finished',
    description:
      'Removes what was made for the copy, and nothing else, then the stack. A finished copy is an ordinary stack, and its applications are deleted as any other.',
  })
  @ApiResponse({ status: 202, type: StackCloneDto })
  @ApiResponse({
    status: 409,
    description: 'The stack is not being made as a copy',
  })
  abandon(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId', ParseUUIDPipe) stackId: string,
    @Req() req: Request,
  ): Promise<StackCloneDto> {
    return this.clones.abandon(userOf(req), projectId, stackId);
  }
}

const userOf = (req: Request): AuthenticatedUser =>
  req.user as AuthenticatedUser;
