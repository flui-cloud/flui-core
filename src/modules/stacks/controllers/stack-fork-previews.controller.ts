import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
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
import { Admin } from '../../auth/decorators/admin.decorator';
import { AdminGuard } from '../../auth/guards/admin.guard';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import {
  ForkPreviewsPlanDto,
  RemoveForkPreviewsDto,
  SavedForkPreviewsDto,
  SetForkPreviewsDto,
} from '../dto/fork-previews.dto';
import { ForkPreviewsService } from '../previews/fork-previews.service';
import { allowForksRisks, stopForksRisks } from '../dto/stack-risks';

/** Whether pull requests of other repositories may run for a stack. Any administrator can say yes, and whoever may change the stack can say no. */
@ApiTags('Stacks')
@ApiBearerAuth()
@ApiParam({ name: 'projectId', format: 'uuid' })
@ApiParam({ name: 'stackId', format: 'uuid' })
@Controller('projects/:projectId/stacks/:stackId/previews/forks')
export class StackForkPreviewsController {
  constructor(private readonly forks: ForkPreviewsService) {}

  @Post('plan')
  @UseGuards(AdminGuard)
  @Admin()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ActionCycle({
    action: 'POST /projects/:projectId/stacks/:stackId/previews/forks/plan',
    outcome: 'returned',
    bind: ['projectId', 'stackId'],
    sentence:
      'see what it would mean to run pull requests of other repositories for stack {stackId}',
    dryRun: () => true,
    consequence: 'Nothing is saved and no repository changes.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'What allowing pull requests of other repositories would mean',
    description:
      'The file added to each repository, what Flui sees to and what stays possible for whoever writes such a pull request, and what it found on the cluster they would run on. Only for an administrator of the installation.',
  })
  @ApiResponse({ status: 200, type: ForkPreviewsPlanDto })
  @ApiResponse({ status: 503, description: 'GitHub does not answer' })
  plan(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: SetForkPreviewsDto,
    @Req() req: Request,
  ): Promise<ForkPreviewsPlanDto> {
    return this.forks.plan(userOf(req), projectId, stackId, dto);
  }

  @Put()
  @UseGuards(AdminGuard)
  @Admin()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ActionCycle({
    action: 'PUT /projects/:projectId/stacks/:stackId/previews/forks',
    risks: allowForksRisks,
    outcome: 'returned',
    bind: ['projectId', 'stackId', 'clusterId'],
    sentence:
      'let pull requests of other repositories run for stack {stackId}, on cluster {clusterId}',
    consequence:
      'Code written by anybody who can open a pull request then runs on that cluster, in your name. Whoever finds a way out of its container gets to the servers of that cluster, the applications on it and the keys kept there. Flui also adds a workflow to the repositories.',
  })
  @ApiOperation({
    summary: 'Allow pull requests of other repositories, on one cluster',
    description:
      'Off until an administrator of the installation asks for it, for one stack and one cluster. The switches of the previews then count for them too. Asked again, it changes the cluster and brings the workflow up to date.',
  })
  @ApiResponse({ status: 200, type: SavedForkPreviewsDto })
  @ApiResponse({
    status: 409,
    description:
      'It is the cluster of the stack or of Flui, it cannot run pull requests, previews are not set up, or images are not kept in the registry of Flui',
  })
  @ApiResponse({ status: 503, description: 'GitHub does not answer' })
  set(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: SetForkPreviewsDto,
    @Req() req: Request,
  ): Promise<SavedForkPreviewsDto> {
    return this.forks.set(userOf(req), projectId, stackId, dto);
  }

  @Delete()
  @RequirePermission(IAM_PERMISSION.APP_WRITE)
  @ActionCycle({
    action: 'DELETE /projects/:projectId/stacks/:stackId/previews/forks',
    risks: stopForksRisks,
    outcome: 'returned',
    bind: ['projectId', 'stackId'],
    sentence:
      'stop running pull requests of other repositories for stack {stackId}',
    consequence:
      'None is built or gets an instance from now on, until an administrator allows it again. The instances there are stay until their end or until somebody removes them, and until their pull request is closed where Flui removes those.',
  })
  @ApiOperation({
    summary: 'Stop building and running pull requests of other repositories',
    description:
      'For whoever may change the stack. It counts at once, also when the workflow could not be taken out of a repository: `changed` says so then.',
  })
  @ApiResponse({ status: 200, type: SavedForkPreviewsDto })
  unset(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Query() query: RemoveForkPreviewsDto,
    @Req() req: Request,
  ): Promise<SavedForkPreviewsDto> {
    return this.forks.unset(userOf(req), projectId, stackId, query);
  }
}

const userOf = (req: Request): AuthenticatedUser =>
  req.user as AuthenticatedUser;
