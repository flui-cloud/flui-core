import { Controller, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { AppAccessGuard } from '../applications/guards/app-access.guard';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import {
  ApplicationProblemsQueryDto,
  ProblemsDto,
  ProblemsQueryDto,
} from './problem.dto';
import { ProblemsService } from './problems.service';

@ApiTags('Problems')
@ApiBearerAuth()
@Controller()
export class ProblemsController {
  constructor(private readonly problems: ProblemsService) {}

  @Get('problems')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'What is wrong now, and why',
    description:
      'The problems of the applications the caller may read and, for whoever manages the infrastructure, of servers and clusters. Each one says its cause, since when, and where to look. The same problem reported twice is one. Open ones only, unless `status` says otherwise.',
  })
  @ApiOkResponse({ type: ProblemsDto })
  list(
    @Query() query: ProblemsQueryDto,
    @Req() req: Request,
  ): Promise<ProblemsDto> {
    return this.problems.list(req.user as AuthenticatedUser, query);
  }

  @Get('applications/:id/problems')
  @UseGuards(AppAccessGuard)
  @ApiOperation({
    summary: 'What is wrong with an application, and what was',
    description:
      'The open problems first, then the past ones. It quotes nothing the application wrote: the evidence is in the diagnosis named by `diagnosisId`, which asks for access to its data.',
  })
  @ApiOkResponse({ type: ProblemsDto })
  ofApplication(
    @Param('id') id: string,
    @Query() query: ApplicationProblemsQueryDto,
  ): Promise<ProblemsDto> {
    return this.problems.ofApplication(id, query);
  }
}
