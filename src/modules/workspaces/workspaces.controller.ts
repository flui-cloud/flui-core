import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  NotFoundException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Request,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Request as HttpRequest } from 'express';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { actorFromRequest } from '../auth/utils/actor.util';
import { hasApplicationLimits } from '../auth/utils/credential-ceiling.util';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import {
  CloseTerminalDto,
  CreateWorkspaceDto,
  CreateWorkspaceJobDto,
  DeleteWorkspaceDto,
  InstallationWorkspaceDto,
  StopWorkspaceDto,
  UpdateWorkspaceDto,
  UpdateWorkspaceJobDto,
  WorkspaceAgentDto,
  WorkspaceChatDto,
  WorkspaceDto,
  WorkspaceFolderDto,
  WorkspaceJobDto,
  WorkspaceJobRunDto,
  WorkspaceOptionsDto,
} from './dto/workspace.dto';
import {
  KeepWorkspaceCopiesDto,
  WorkspaceCopyDto,
  WorkspaceDestinationDto,
} from './dto/workspace-copy.dto';
import { WorkspaceChatService } from './workspace-chat.service';
import { WorkspaceCopiesService } from './workspace-copies.service';
import { WorkspaceJobsService } from './workspace-jobs.service';
import { WorkspacesService } from './workspaces.service';
import { TERMINAL_NAME, WORKSPACE_CODE } from './workspaces.core';

type WorkspacesRequest = HttpRequest & { user: AuthenticatedUser };

/**
 * The caller's own Workspaces. An agent may read that they are there; setting
 * one up, turning it on or giving it work is for the person it belongs to.
 * Nothing that only reads turns one on.
 */
@ApiTags('Workspaces')
@ApiBearerAuth()
@Controller('workspaces')
export class WorkspacesController {
  constructor(
    private readonly workspaces: WorkspacesService,
    private readonly jobs: WorkspaceJobsService,
    private readonly copies: WorkspaceCopiesService,
    private readonly chats: WorkspaceChatService,
    private readonly access: ApplicationAccessService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Your Workspaces' })
  @ApiOkResponse({ type: [WorkspaceDto] })
  async list(@Request() req: WorkspacesRequest): Promise<WorkspaceDto[]> {
    return hasApplicationLimits(req.user) ? [] : this.workspaces.list(req.user);
  }

  @Get('options')
  @ApiOperation({ summary: 'What a Workspace can be, and where it can run' })
  @ApiOkResponse({ type: WorkspaceOptionsDto })
  options(@Request() req: WorkspacesRequest): Promise<WorkspaceOptionsDto> {
    return this.workspaces.options(whole(req));
  }

  @Get('all')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary:
      'Every Workspace of the installation: whose it is and whether it is on, never what is in it',
  })
  @ApiOkResponse({ type: [InstallationWorkspaceDto] })
  all(@Request() req: WorkspacesRequest): Promise<InstallationWorkspaceDto[]> {
    whole(req);
    return this.workspaces.all();
  }

  @Get('backups')
  @ApiOperation({
    summary:
      'The backups of your Workspaces, those of deleted ones included, last first',
  })
  @ApiOkResponse({ type: [WorkspaceCopyDto] })
  async listCopies(
    @Request() req: WorkspacesRequest,
  ): Promise<WorkspaceCopyDto[]> {
    return hasApplicationLimits(req.user) ? [] : this.copies.list(req.user);
  }

  @Get('backups/destinations')
  @ApiOperation({ summary: 'Where backups of a Workspace can go, by name' })
  @ApiOkResponse({ type: [WorkspaceDestinationDto] })
  destinations(
    @Request() req: WorkspacesRequest,
  ): Promise<WorkspaceDestinationDto[]> {
    return this.copies.destinationsFor(whole(req));
  }

  @Delete('backups/:backupId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete one backup for good' })
  @ApiNoContentResponse()
  async forgetCopy(
    @Request() req: WorkspacesRequest,
    @Param('backupId', ParseUUIDPipe) backupId: string,
  ): Promise<void> {
    await this.copies.forget(await this.person(req), backupId);
  }

  @Post()
  @ApiOperation({ summary: 'Set up a Workspace and turn it on' })
  @ApiCreatedResponse({ type: WorkspaceDto })
  async create(
    @Request() req: WorkspacesRequest,
    @Body() dto: CreateWorkspaceDto,
  ): Promise<WorkspaceDto> {
    return this.workspaces.create(await this.person(req), dto);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One of your Workspaces' })
  @ApiOkResponse({ type: WorkspaceDto })
  async one(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WorkspaceDto> {
    return this.workspaces.get(reader(req), id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Change a Workspace' })
  @ApiOkResponse({ type: WorkspaceDto })
  async update(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWorkspaceDto,
  ): Promise<WorkspaceDto> {
    return this.workspaces.update(await this.person(req), id, dto);
  }

  @Post(':id/start')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Turn it on' })
  @ApiAcceptedResponse({ type: WorkspaceDto })
  async start(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WorkspaceDto> {
    return this.workspaces.start(await this.person(req), id);
  }

  @Post(':id/stop')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Turn it off. Its files and scheduled jobs stay; what is running in it is named first',
  })
  @ApiAcceptedResponse({ type: WorkspaceDto })
  async stop(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StopWorkspaceDto,
  ): Promise<WorkspaceDto> {
    return this.workspaces.stop(await this.person(req), id, !!dto?.force);
  }

  @Post(':id/terminals/:terminal/close')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Close one of its terminals; something running in it is said first',
  })
  @ApiOkResponse({ type: WorkspaceDto })
  async closeTerminal(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('terminal') terminal: string,
    @Body() dto: CloseTerminalDto,
  ): Promise<WorkspaceDto> {
    const owner = await this.person(req);
    if (!TERMINAL_NAME.test(terminal)) {
      throw new BadRequestException('Not the name of a terminal');
    }
    return this.workspaces.closeTerminal(owner, id, terminal, !!dto?.force);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Delete it with its files. Its backups stay' })
  @ApiAcceptedResponse()
  async remove(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DeleteWorkspaceDto,
  ): Promise<void> {
    await this.workspaces.remove(await this.person(req), id, dto.name);
  }

  @Get(':id/agents')
  @ApiOperation({ summary: 'The coding agents it can have, and which it has' })
  @ApiOkResponse({ type: [WorkspaceAgentDto] })
  async agents(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WorkspaceAgentDto[]> {
    return this.workspaces.agents(await this.person(req), id);
  }

  @Get(':id/chats')
  @ApiOperation({ summary: 'The conversations with its agents, last first' })
  @ApiOkResponse({ type: [WorkspaceChatDto] })
  async listChats(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WorkspaceChatDto[]> {
    return this.chats.list(await this.person(req), id);
  }

  @Delete(':id/chats/:chatId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'End a conversation and delete it from the Workspace',
  })
  @ApiNoContentResponse()
  async removeChat(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('chatId', ParseUUIDPipe) chatId: string,
  ): Promise<void> {
    await this.chats.forget(await this.person(req), id, chatId);
  }

  @Get(':id/folders')
  @ApiOperation({ summary: 'The folders of its files' })
  @ApiOkResponse({ type: [WorkspaceFolderDto] })
  async folders(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WorkspaceFolderDto[]> {
    return this.workspaces.folders(await this.person(req), id);
  }

  @Put(':id/backups/destination')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Back up its files every day, or stop doing so' })
  @ApiNoContentResponse()
  async keepCopies(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KeepWorkspaceCopiesDto,
  ): Promise<void> {
    await this.copies.keepOn(await this.person(req), id, dto.destinationId);
  }

  @Post(':id/backups')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Back up its files now. Tools and their sign-ins are never included',
  })
  @ApiAcceptedResponse({ type: WorkspaceCopyDto })
  async takeCopy(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WorkspaceCopyDto> {
    return this.copies.take(await this.person(req), id);
  }

  @Post(':id/backups/:backupId/bring-back')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Bring a backup back into a new folder of this Workspace',
  })
  @ApiAcceptedResponse({ type: WorkspaceCopyDto })
  async bringBack(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('backupId', ParseUUIDPipe) backupId: string,
  ): Promise<WorkspaceCopyDto> {
    return this.copies.bringBack(await this.person(req), id, backupId);
  }

  @Get(':id/jobs')
  @ApiOperation({ summary: 'Its scheduled jobs' })
  @ApiOkResponse({ type: [WorkspaceJobDto] })
  async listJobs(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WorkspaceJobDto[]> {
    const jobs = await this.jobs.list(reader(req), id);
    return isAgent(req) ? jobs.map(({ command: _, ...job }) => job) : jobs;
  }

  @Get(':id/jobs/runs')
  @ApiOperation({ summary: 'What its scheduled jobs did, last first' })
  @ApiOkResponse({ type: [WorkspaceJobRunDto] })
  async listRuns(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WorkspaceJobRunDto[]> {
    return this.jobs.listRuns(reader(req), id);
  }

  @Post(':id/jobs')
  @ApiOperation({ summary: 'Schedule a job in it' })
  @ApiCreatedResponse({ type: WorkspaceJobDto })
  async createJob(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateWorkspaceJobDto,
  ): Promise<WorkspaceJobDto> {
    return this.jobs.create(await this.person(req), id, dto);
  }

  @Post(':id/jobs/pause')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Hold all its scheduled jobs' })
  @ApiOkResponse({ type: [WorkspaceJobDto] })
  async pauseJobs(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WorkspaceJobDto[]> {
    return this.jobs.pause(await this.person(req), id, true);
  }

  @Post(':id/jobs/resume')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Let them run again, from the next time on' })
  @ApiOkResponse({ type: [WorkspaceJobDto] })
  async resumeJobs(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WorkspaceJobDto[]> {
    return this.jobs.pause(await this.person(req), id, false);
  }

  @Patch(':id/jobs/:jobId')
  @ApiOperation({ summary: 'Change a scheduled job' })
  @ApiOkResponse({ type: WorkspaceJobDto })
  async updateJob(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('jobId', ParseUUIDPipe) jobId: string,
    @Body() dto: UpdateWorkspaceJobDto,
  ): Promise<WorkspaceJobDto> {
    return this.jobs.update(await this.person(req), id, jobId, dto);
  }

  @Delete(':id/jobs/:jobId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a scheduled job' })
  @ApiNoContentResponse()
  async removeJob(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('jobId', ParseUUIDPipe) jobId: string,
  ): Promise<void> {
    await this.jobs.remove(await this.person(req), id, jobId);
  }

  @Post(':id/block')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Turn off anybody’s Workspace and keep it off',
  })
  @ApiNoContentResponse()
  async block(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    await this.person(req);
    await this.workspaces.block(id, true);
  }

  @Post(':id/unblock')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({ summary: 'Let its owner use it again' })
  @ApiNoContentResponse()
  async unblock(
    @Request() req: WorkspacesRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    await this.person(req);
    await this.workspaces.block(id, false);
  }

  private async person(req: WorkspacesRequest): Promise<AuthenticatedUser> {
    if (isAgent(req) || hasApplicationLimits(req.user)) {
      throw forPeople();
    }
    if (await this.access.isSandboxGuest(req.user)) {
      throw new ForbiddenException('Workspaces are not part of this space.');
    }
    return req.user;
  }
}

const isAgent = (req: WorkspacesRequest) =>
  actorFromRequest(req as unknown as Parameters<typeof actorFromRequest>[0])
    .kind === 'agent';

function forPeople(): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    code: WORKSPACE_CODE.FOR_PEOPLE,
    message:
      'A Workspace is set up, opened and given work by the person it belongs to. An agent can only see that it is there.',
  });
}

/** A key made for part of the installation says nothing about the rest of its owner's things. */
function whole(req: WorkspacesRequest): AuthenticatedUser {
  if (hasApplicationLimits(req.user)) throw forPeople();
  return req.user;
}

function reader(req: WorkspacesRequest): AuthenticatedUser {
  if (!hasApplicationLimits(req.user)) return req.user;
  throw new NotFoundException('There is no such Workspace');
}
