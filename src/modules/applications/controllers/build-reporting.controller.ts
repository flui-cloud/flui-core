import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  BuildReportingDto,
  BuildReportingRepairDto,
  RepairBuildReportingDto,
} from '../dto/build-reporting.dto';
import { AppAccessGuard, AppAction } from '../guards/app-access.guard';
import { BuildReportingService } from '../services/build-reporting.service';

@ApiTags('Applications')
@ApiBearerAuth()
@Controller('applications/:id/build-reporting')
@UseGuards(AppAccessGuard)
export class BuildReportingController {
  constructor(private readonly buildReporting: BuildReportingService) {}

  @Get()
  @AppAction(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'Whether the builds of this application can report back',
    description:
      'Applications of one repository used to share a single secret, and adding one could cut the others off. This only says so; nothing is changed until somebody starts the repair.',
  })
  @ApiResponse({ status: 200, type: BuildReportingDto })
  view(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<BuildReportingDto> {
    return this.buildReporting.view(req.user as AuthenticatedUser, id);
  }

  @Post('repair')
  @HttpCode(HttpStatus.OK)
  @AppAction(IAM_PERMISSION.APP_DEPLOY)
  @ActionCycle({
    action: 'POST /applications/:id/build-reporting/repair',
    bind: ['id'],
    outcome: 'returned',
    sentence:
      'replace the build secret shared by the repository of application {id}',
    consequence:
      'The secret is replaced on GitHub and for every application that shares it. Nothing is built or released. If another Flui installation deploys from the same repository, its shared secret changes too and its builds stop reporting back until it is repaired there. Flui cannot tell whether there is one.',
  })
  @ApiOperation({
    summary: 'Replace the shared secret and bring its applications in step',
    description:
      'Writes a new value to the repository on GitHub, then to every application whose workflow reads it. Nothing is committed, built or released. If another Flui installation deploys from the same repository, its shared secret changes too and its builds stop reporting back until it is repaired there. Flui cannot tell whether there is one.',
  })
  @ApiResponse({ status: 200, type: BuildReportingRepairDto })
  @ApiResponse({
    status: 403,
    description: 'Not allowed to deploy every application it would change',
  })
  repair(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
    @Body() dto?: RepairBuildReportingDto,
  ): Promise<BuildReportingRepairDto> {
    return this.buildReporting.repair(req.user as AuthenticatedUser, id, {
      force: dto?.force === true,
    });
  }
}
