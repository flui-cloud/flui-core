import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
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
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { actorFromRequest } from '../../auth/utils/actor.util';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import {
  AskPreviewDto,
  SetStackPreviewsDto,
} from '../dto/preview-settings.dto';
import {
  SavedStackPreviewsDto,
  StackPreviewsPlanDto,
} from '../dto/stack-previews-plan.dto';
import {
  PreviewPullRequestDto,
  StackPreviewsDto,
} from '../dto/stack-previews.dto';
import { DATA_VOUCHED } from '../dto/stack-instance-request.dto';
import { StackPreviewSettingsService } from '../previews/stack-preview-settings.service';
import {
  previewsClause,
  turnsPreviewsOn,
} from '../previews/stack-previews.core';
import { askPreviewRisks, previewsRisks } from '../dto/stack-risks';

/** Temporary instances of the pull requests of one stack: what Flui does by itself, and asking for one. */
@ApiTags('Stacks')
@ApiBearerAuth()
@ApiParam({ name: 'projectId', format: 'uuid' })
@ApiParam({ name: 'stackId', format: 'uuid' })
@Controller('projects/:projectId/stacks/:stackId/previews')
export class StackPreviewsController {
  constructor(private readonly previews: StackPreviewSettingsService) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'What Flui does for the pull requests of a stack',
    description:
      'The settings, which applications can be built from a pull request, and how far Flui is with each one it follows. Everything is off until somebody turns it on.',
  })
  @ApiResponse({ status: 200, type: StackPreviewsDto })
  get(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Req() req: Request,
  ): Promise<StackPreviewsDto> {
    return this.previews.get(userOf(req), projectId, stackId);
  }

  @Post('plan')
  @RequirePermission(IAM_PERMISSION.APP_WRITE)
  @ActionCycle({
    action: 'POST /projects/:projectId/stacks/:stackId/previews/plan',
    outcome: 'returned',
    bind: ['projectId', 'stackId'],
    sentence:
      'see what the preview settings of stack {stackId} would do before saving them',
    dryRun: () => true,
    consequence: 'Nothing is saved and no repository changes.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'What saving preview settings would do',
    description:
      'The files and secrets Flui would add to the repositories or take out of them, what stands in the way, and in `notes` the instances of closed pull requests that saving would remove at once. Nothing changes.',
  })
  @ApiResponse({ status: 200, type: StackPreviewsPlanDto })
  @ApiResponse({ status: 503, description: 'GitHub does not answer' })
  plan(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: SetStackPreviewsDto,
    @Req() req: Request,
  ): Promise<StackPreviewsPlanDto> {
    return this.previews.plan(userOf(req), projectId, stackId, dto);
  }

  @Put()
  @RequirePermission(IAM_PERMISSION.APP_WRITE)
  @ActionCycle({
    action: 'PUT /projects/:projectId/stacks/:stackId/previews',
    risks: previewsRisks,
    outcome: 'returned',
    bind: ['projectId', 'stackId'],
    sentence: 'change the preview settings of stack {stackId}',
    consequence:
      'Flui stops making, updating and removing temporary instances of its pull requests by itself. Those there are stay until they end. With last backups turned off, those past their end whose last backup has not begun are deleted at once, without it, and the others go without one.',
    clause: previewsClause,
    everyTime: {
      asks: turnsPreviewsOn,
      consequence:
        'From now on, and until somebody turns it off, Flui makes, updates or removes temporary instances of its pull requests by itself, in your name. They use room on the cluster and the build minutes of the repositories, where Flui may add or remove a workflow. With `onForcePush` at `recreate`, the data in one is thrown away when the history of its pull request is rewritten. With removing on, the instances of pull requests closed already can go as soon as it is saved, with the data inside: the plan says which. With `lastBackup` turned off, those past their end whose last backup has not begun are deleted at once, without it, and the others go without one.',
    },
  })
  @ApiOperation({
    summary: 'Set what Flui does for the pull requests of a stack',
    description:
      'Replaces the settings: a switch left out is off. What is on is done in the name of whoever saves it, for as long as they may do it. The repositories named in `setUp` get a workflow and its secrets; no other one is touched. When a repository cannot be set up, nothing is turned on.',
  })
  @ApiResponse({ status: 200, type: SavedStackPreviewsDto })
  @ApiResponse({
    status: 409,
    description:
      'No application is set up, the cluster cannot run pull requests, they would last too long, or it is not asked by a person',
  })
  @ApiResponse({ status: 503, description: 'GitHub does not answer' })
  set(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: SetStackPreviewsDto,
    @Req() req: Request,
  ): Promise<SavedStackPreviewsDto> {
    return this.previews.set(userOf(req), projectId, stackId, dto);
  }

  @Post('pull-requests')
  @RequirePermission(IAM_PERMISSION.APP_CREATE)
  @ActionCycle({
    action: 'POST /projects/:projectId/stacks/:stackId/previews/pull-requests',
    risks: askPreviewRisks,
    outcome: 'saved',
    bind: ['projectId', 'stackId'],
    sentence:
      'make temporary instances of the pull requests of stack {stackId}',
    consequence:
      'Its last commit is built on GitHub, then a copy of the stack starts with it, without data and with new passwords, and uses room on the cluster until it ends. If there is one already, it is brought to that commit, on the data it has or on that of the new backup if one is named; where the settings of the previews say so, its data is deleted when its history was rewritten.',
    everyTime: {
      ...DATA_VOUCHED,
      consequence:
        'Its last commit is built on GitHub and runs, migrations included, on the data the instance of this pull request has now. Flui takes it that a person looked at that data and found it good: it cannot check it.',
    },
  })
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Ask for a temporary instance of one pull request',
    description:
      'Whatever the settings are. Answers at once: Flui builds the last commit, then makes the instance, or updates the one there is. Also how to get back one that was removed, or to try again one that stopped: when its data needs a check, only with `dataChecked`.',
  })
  @ApiResponse({ status: 202, type: PreviewPullRequestDto })
  @ApiResponse({
    status: 409,
    description:
      'It is closed, it comes from another repository, or no application is set up',
  })
  @ApiResponse({ status: 503, description: 'GitHub does not answer' })
  ask(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: AskPreviewDto,
    @Req() req: Request,
  ): Promise<PreviewPullRequestDto> {
    return this.previews.ask(userOf(req), projectId, stackId, dto, {
      agent: actorFromRequest(req as never).kind === 'agent',
    });
  }
}

const userOf = (req: Request): AuthenticatedUser =>
  req.user as AuthenticatedUser;
