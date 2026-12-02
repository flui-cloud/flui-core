import { Body, Controller, Delete, Get, Put, Req } from '@nestjs/common';
import { Request } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import { StatusReportService } from './status-report.service';
import { StatusReportSenderService } from './status-report-sender.service';
import { StatusReportDestinationDto } from './status-report.dto';
import { InstallationKeys } from '../iam/decorators/installation-keys.decorator';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';

@ApiTags('Installation')
@ApiBearerAuth()
@Controller('installation/status-report')
export class StatusReportController {
  constructor(
    private readonly reports: StatusReportService,
    private readonly sender: StatusReportSenderService,
  ) {}

  @Get()
  @RequireSection('clusters')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary:
      "The installation's state in the public flui.status/v1 format: versions, clusters and nodes, alerts by rule, access, the SSH CA; no application data",
  })
  get() {
    return this.reports.report();
  }

  @Get('destination')
  @RequireSection('clusters')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary:
      'Whether the report is sent to a pilot centre, where, and how the last send went',
  })
  destination() {
    return this.sender.view();
  }

  /**
   * Sending the installation's state outside it is the owner's call, like any
   * other key of the installation.
   */
  @Put('destination')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @InstallationKeys()
  @ApiOperation({
    summary:
      'Send the report every hour to a pilot centre, over https, with the token it gave you',
  })
  turnOn(@Body() body: StatusReportDestinationDto, @Req() req: Request) {
    const user = req.user as AuthenticatedUser | undefined;
    return this.sender.turnOn(body.url, body.token, user?.email ?? null);
  }

  @Delete('destination')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @InstallationKeys()
  @ApiOperation({ summary: 'Stop sending the report' })
  turnOff() {
    return this.sender.turnOff();
  }
}
