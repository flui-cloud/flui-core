import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import { NodeMaintenanceService } from './node-maintenance.service';
import { SecurityUpdatesDto } from './node-maintenance.dto';
import { ActionCycle } from '../action-cycle/action-cycle.decorator';

@ApiTags('Clusters')
@ApiBearerAuth()
@Controller('infrastructure/clusters/:clusterId')
export class NodeMaintenanceController {
  constructor(private readonly maintenance: NodeMaintenanceService) {}

  @Get('node-maintenance')
  @RequireSection('clusters')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary:
      'Per node: security updates on or off, whether it waits for a reboot and since when, its last boot; with the cluster switch and next window',
  })
  view(@Param('clusterId', ParseUUIDPipe) clusterId: string) {
    return this.maintenance.view(clusterId);
  }

  @Put('security-updates')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ActionCycle({
    action: 'PUT /infrastructure/clusters/:clusterId/security-updates',
    bind: ['clusterId'],
    sentence:
      'turn the operating system security updates of cluster {clusterId} on or off',
    consequence:
      'Off leaves every node unpatched until they are turned on again, and the alerts report it all along.',
  })
  @ApiOperation({
    summary:
      "Turn the operating system's own security updates on or off on every node",
  })
  setSecurityUpdates(
    @Param('clusterId', ParseUUIDPipe) clusterId: string,
    @Body() body: SecurityUpdatesDto,
  ) {
    return this.maintenance.setSecurityUpdates(clusterId, body.enabled);
  }
}
