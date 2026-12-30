import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Res,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import { SECTION } from '../iam/constants/iam-sections';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { ProjectsService } from './projects.service';
import { CreateProjectDto } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';
import { ActionCycle } from '../action-cycle/action-cycle.decorator';
import {
  ConfirmedInstancesDto,
  asksForInstances,
  instancesClause,
} from '../stacks/dto/confirmed-instances.dto';
import { namedInstance } from '../stacks/removal/removal-errors';

/**
 * Reads are auth-only (projects are low-sensitivity reference data, like
 * clusters); the five writes ask for the `projects` section, which is
 * `iam:assign-role` at global scope — the same gate the sidebar entry uses.
 *
 * No `project:manage` of its own: a project is an org-and-RBAC grouping, not a
 * subject with a life of its own, and the section already names exactly the
 * population that decides who belongs where. The two reads stay open, as they
 * were: nobody counted their callers, and closing them here would have been a
 * change nobody asked for.
 */
@Controller('projects')
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @Get()
  list() {
    return this.projects.list();
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.projects.get(id);
  }

  @Post()
  @RequireSection(SECTION.PROJECTS)
  create(@Body() dto: CreateProjectDto) {
    return this.projects.create(dto);
  }

  @Patch(':id')
  @RequireSection(SECTION.PROJECTS)
  update(@Param('id') id: string, @Body() dto: UpdateProjectDto) {
    return this.projects.update(id, dto);
  }

  @Delete(':id')
  @RequireSection(SECTION.PROJECTS)
  @RequirePermission(IAM_PERMISSION.IAM_ASSIGN_ROLE)
  @ActionCycle({
    action: 'DELETE /projects/:id',
    outcome: { watch: 'instances-gone' },
    bind: ['id'],
    sentence: 'delete project {id}',
    clause: instancesClause,
    consequence:
      'The temporary instances of the project are removed with the data inside them, which cannot be recovered. The project itself goes once they are gone.',
    everyTime: { asks: asksForInstances, only: true },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete a project',
    description:
      'Refused while it holds applications or temporary instances. Temporary instances named in the request are asked to go: the answer is then 202 with those still going, and the project is deleted by asking again once they are gone.',
  })
  @ApiBody({ type: ConfirmedInstancesDto, required: false })
  @ApiResponse({ status: 204, description: 'The project is gone' })
  @ApiResponse({
    status: 202,
    description: 'Not deleted yet: its temporary instances are being removed',
  })
  @ApiResponse({
    status: 409,
    description: 'It still holds applications, or instances not named',
  })
  async remove(
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
    @Body() dto?: ConfirmedInstancesDto,
  ) {
    const leaving = await this.projects.remove(id, dto?.removeInstances);
    if (!leaving.length) return;
    response.status(HttpStatus.ACCEPTED);
    return { deleted: false, waitingFor: leaving.map(namedInstance) };
  }

  @Post(':id/apps/:appId')
  @RequireSection(SECTION.PROJECTS)
  @HttpCode(HttpStatus.NO_CONTENT)
  assign(@Param('id') id: string, @Param('appId') appId: string) {
    return this.projects.assignApp(id, appId);
  }

  @Delete(':id/apps/:appId')
  @RequireSection(SECTION.PROJECTS)
  @RequirePermission(IAM_PERMISSION.IAM_ASSIGN_ROLE)
  @HttpCode(HttpStatus.NO_CONTENT)
  unassign(@Param('appId') appId: string) {
    return this.projects.unassignApp(appId);
  }
}
