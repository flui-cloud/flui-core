import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { ActionCycle } from '../action-cycle/action-cycle.decorator';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import { describeNameServers } from '../infrastructure/clusters/utils/name-servers.core';
import { NameServersChoiceDto, choiceOf } from './name-servers.dto';
import { NameServersService } from './name-servers.service';
import { NameServersView } from './name-servers-view.core';

@ApiTags('Clusters')
@ApiBearerAuth()
@Controller('infrastructure/clusters/:clusterId/name-servers')
@RequireSection('infrastructure')
@RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
export class NameServersController {
  constructor(private readonly names: NameServersService) {}

  @Get()
  @ApiOperation({
    summary:
      'The name servers a cluster looks names up through, and whether each of its servers gets an answer from them',
  })
  view(
    @Param('clusterId', ParseUUIDPipe) clusterId: string,
  ): Promise<NameServersView> {
    return this.names.view(clusterId);
  }

  @Put()
  @ActionCycle({
    action: 'PUT /infrastructure/clusters/:clusterId/name-servers',
    bind: ['clusterId'],
    sentence: 'change the name servers of cluster {clusterId}',
    clause: (body) =>
      `to ${describeNameServers(choiceOf(body as NameServersChoiceDto))}`,
    consequence:
      'They are tried from every server first. Then the servers change one at a time, without a restart, and go back by themselves if names stop being found. Whoever runs them sees which names the cluster looks up.',
    outcome: {
      operation: (result) =>
        (result as NameServersView | null)?.change?.operationId,
    },
  })
  @ApiOperation({
    summary: 'Change the name servers of a cluster, on every server',
    description:
      'Takes the whole list. Answers at once with the view: `change` is the operation that does it, one server at a time. Nothing changes when a new one does not answer from every server.',
  })
  change(
    @Param('clusterId', ParseUUIDPipe) clusterId: string,
    @Body() body: NameServersChoiceDto,
    @Req() req: Request,
  ): Promise<NameServersView> {
    const user = req.user as AuthenticatedUser | undefined;
    return this.names.change(clusterId, choiceOf(body), {
      userId: user?.userId,
      email: user?.email,
    });
  }
}
