import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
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
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import {
  ConfirmedInstancesDto,
  asksForInstances,
  instancesClause,
} from '../dto/confirmed-instances.dto';
import {
  ImportStackDto,
  StackImportResponseDto,
  StackManifestResponseDto,
} from '../dto/stack-manifest.dto';
import {
  CreateStackDto,
  SetStackComponentsDto,
  StackSuggestionsQueryDto,
  UpdateStackDto,
} from '../dto/stack-request.dto';
import {
  StackDetailResponseDto,
  StackResponseDto,
  StackSuggestionsResponseDto,
} from '../dto/stack-response.dto';
import { importStackClause, importsPlanOnly } from '../stack-import-clause';
import { StackManifestService } from '../services/stack-manifest.service';
import { importEnded } from './stack-outcomes';
import { StacksService } from '../services/stacks.service';
import {
  componentsRisks,
  dissolveRisks,
  groupRisks,
  importRisks,
  renameRisks,
} from '../dto/stack-risks';

/**
 * The permission on each route is asked of the caller anywhere; that they hold
 * it in this project, and on every application touched, is asked by the
 * service.
 */
@ApiTags('Stacks')
@ApiBearerAuth()
@ApiParam({ name: 'projectId', format: 'uuid' })
@Controller('projects/:projectId/stacks')
export class StacksController {
  constructor(
    private readonly stacks: StacksService,
    private readonly manifests: StackManifestService,
  ) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'List the stacks of a project',
    description:
      'The saved stacks, and every catalog install and application in none of them shown as a stack of its own (`saved: false`). Only applications you may read are listed.',
  })
  @ApiResponse({ status: 200, type: [StackResponseDto] })
  list(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Req() req: Request,
  ): Promise<StackResponseDto[]> {
    return this.stacks.list(userOf(req), projectId);
  }

  @Get('suggestions')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'What could go in a stack with an application',
    description:
      'Reads how applications already use each other: attached services, catalog dependencies and variables, encrypted ones included. It says which variable names an application, never what the variable holds, and groups nothing.',
  })
  @ApiResponse({ status: 200, type: StackSuggestionsResponseDto })
  suggestions(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Query() query: StackSuggestionsQueryDto,
    @Req() req: Request,
  ): Promise<StackSuggestionsResponseDto> {
    return this.stacks.suggest(userOf(req), projectId, query.applicationId);
  }

  @Get(':stackId')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({ summary: 'One stack, with what needs looking at' })
  @ApiParam({
    name: 'stackId',
    description: 'A stack id, or the `install:` or `app:` id from the list.',
  })
  @ApiResponse({ status: 200, type: StackDetailResponseDto })
  @ApiResponse({ status: 404, description: 'No such stack in this project' })
  get(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Req() req: Request,
  ): Promise<StackDetailResponseDto> {
    return this.stacks.get(userOf(req), projectId, stackId);
  }

  @Get(':stackId/export')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'A stack as a file',
    description:
      'Where each application comes from (a repository, its flui.yaml and branch, or a catalog app and its version), never a copy of its configuration. No value of a variable is in it: those to fill in are listed by name.',
  })
  @ApiParam({
    name: 'stackId',
    description: 'A stack id, or the `install:` or `app:` id from the list.',
  })
  @ApiResponse({ status: 200, type: StackManifestResponseDto })
  @ApiResponse({
    status: 409,
    description: 'An application of it cannot be described in a file',
  })
  export(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Req() req: Request,
  ): Promise<StackManifestResponseDto> {
    return this.manifests.export(userOf(req), projectId, stackId);
  }

  @Post('import')
  @RequirePermission(IAM_PERMISSION.APP_CREATE)
  @ActionCycle({
    action: 'POST /projects/:projectId/stacks/import',
    risks: importRisks,
    outcome: { read: importEnded },
    sentence: 'create the applications of a stack file',
    clause: importStackClause,
    dryRun: importsPlanOnly,
    consequence:
      'The applications in the file that are missing are created and started. Those already there stay as they are.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Create a stack from a file',
    description:
      'With `planOnly`, says what would be created, what is there already and what is missing. Without it, creates what is missing; nothing is created when the plan has something blocked. If a component fails the others go on, and importing the same file again creates only what is missing.',
  })
  @ApiResponse({ status: 200, type: StackImportResponseDto })
  @ApiResponse({ status: 400, description: 'The file cannot be used' })
  @ApiResponse({
    status: 409,
    description: 'Another import is running, or the name is taken elsewhere',
  })
  @ApiResponse({
    status: 422,
    description: 'Something in the plan is blocked: nothing was created',
  })
  import(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() dto: ImportStackDto,
    @Req() req: Request,
  ): Promise<StackImportResponseDto> {
    return this.manifests.import(userOf(req), projectId, dto);
  }

  @Post()
  @RequirePermission(IAM_PERMISSION.APP_WRITE)
  @ActionCycle({
    action: 'POST /projects/:projectId/stacks',
    risks: groupRisks,
    outcome: 'returned',
    bind: ['projectId'],
    sentence: 'group applications into stacks in project {projectId}',
    consequence:
      'The applications are shown together as one stack. None of them restarts or changes.',
  })
  @ApiOperation({
    summary: 'Create a stack from existing applications',
    description:
      'The applications must be in this project and on one cluster; they can come from different repositories. Nothing restarts.',
  })
  @ApiResponse({ status: 201, type: StackDetailResponseDto })
  @ApiResponse({
    status: 409,
    description:
      'An application is in another stack, project or cluster, or a name is taken',
  })
  create(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() dto: CreateStackDto,
    @Req() req: Request,
  ): Promise<StackDetailResponseDto> {
    return this.stacks.create(userOf(req), projectId, dto);
  }

  @Patch(':stackId')
  @RequirePermission(IAM_PERMISSION.APP_WRITE)
  @ActionCycle({
    action: 'PATCH /projects/:projectId/stacks/:stackId',
    risks: renameRisks,
    outcome: 'returned',
    bind: ['projectId', 'stackId'],
    sentence: 'rename stack {stackId}',
    consequence: 'Only the name of the group changes.',
  })
  @ApiOperation({ summary: 'Rename a stack' })
  @ApiParam({ name: 'stackId', format: 'uuid' })
  @ApiResponse({ status: 200, type: StackDetailResponseDto })
  update(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: UpdateStackDto,
    @Req() req: Request,
  ): Promise<StackDetailResponseDto> {
    return this.stacks.update(userOf(req), projectId, stackId, dto);
  }

  @Put(':stackId/components')
  @RequirePermission(IAM_PERMISSION.APP_WRITE)
  @ActionCycle({
    action: 'PUT /projects/:projectId/stacks/:stackId/components',
    risks: componentsRisks,
    outcome: 'returned',
    bind: ['projectId', 'stackId'],
    sentence: 'change which applications are in stack {stackId}',
    consequence:
      'Applications join or leave the group. None of them restarts, changes or is removed.',
  })
  @ApiOperation({
    summary: 'Set the components and shared dependencies of a stack',
    description:
      'Replaces the list of components. One left out leaves the stack and keeps running.',
  })
  @ApiParam({ name: 'stackId', format: 'uuid' })
  @ApiResponse({ status: 200, type: StackDetailResponseDto })
  @ApiResponse({
    status: 409,
    description:
      'An application is in another stack, project or cluster, or a name is taken',
  })
  setComponents(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: SetStackComponentsDto,
    @Req() req: Request,
  ): Promise<StackDetailResponseDto> {
    return this.stacks.setComponents(userOf(req), projectId, stackId, dto);
  }

  @Delete(':stackId')
  @RequirePermission(IAM_PERMISSION.APP_WRITE)
  @ActionCycle({
    action: 'DELETE /projects/:projectId/stacks/:stackId',
    risks: dissolveRisks,
    outcome: { watch: 'instances-gone' },
    bind: ['projectId', 'stackId'],
    sentence: 'dissolve stack {stackId}, keeping its applications',
    consequence:
      'The group goes, and the files Flui added for its previews are taken out of the repositories, or a pull request is opened to do it. Its applications and their data stay as they are.',
    clause: instancesClause,
    everyTime: {
      asks: asksForInstances,
      consequence:
        'The group goes, and its temporary instances are removed with the data inside them, which cannot be recovered. The files Flui added for its previews are taken out of the repositories, or a pull request is opened to do it. Its own applications and their data stay as they are.',
    },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Dissolve a stack',
    description:
      'Removes the group and nothing else: every application keeps running with its data. Refused while it has temporary instances, unless every one of them is named: those are then removed, with their data. About ten minutes later the files Flui added to the repositories for previews are taken out, or a pull request is opened to do it.',
  })
  @ApiParam({ name: 'stackId', format: 'uuid' })
  @ApiBody({ type: ConfirmedInstancesDto, required: false })
  @ApiResponse({ status: 204, description: 'The stack is gone' })
  @ApiResponse({
    status: 409,
    description: 'It has temporary instances that were not named',
  })
  dissolve(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Req() req: Request,
    @Body() dto?: ConfirmedInstancesDto,
  ): Promise<void> {
    return this.stacks.dissolve(
      userOf(req),
      projectId,
      stackId,
      dto?.removeInstances,
    );
  }
}

const userOf = (req: Request): AuthenticatedUser =>
  req.user as AuthenticatedUser;
