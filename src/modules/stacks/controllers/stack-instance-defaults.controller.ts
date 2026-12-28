import {
  Body,
  Controller,
  Param,
  ParseUUIDPipe,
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
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { asksToOpen } from '../core/instance-settings.core';
import { StackInstanceDefaultsDto } from '../dto/instance-settings.dto';
import { StackDetailResponseDto } from '../dto/stack-response.dto';
import { StackInstanceDefaultsService } from '../services/stack-instance-defaults.service';
import { instanceDefaultsRisks } from '../dto/stack-risks';

@ApiTags('Stacks')
@ApiBearerAuth()
@ApiParam({ name: 'projectId', format: 'uuid' })
@ApiParam({ name: 'stackId', format: 'uuid' })
@Controller('projects/:projectId/stacks/:stackId/instance-defaults')
export class StackInstanceDefaultsController {
  constructor(private readonly defaults: StackInstanceDefaultsService) {}

  @Put()
  @RequirePermission(IAM_PERMISSION.APP_WRITE)
  @ActionCycle({
    action: 'PUT /projects/:projectId/stacks/:stackId/instance-defaults',
    risks: instanceDefaultsRisks,
    outcome: 'returned',
    bind: ['projectId', 'stackId'],
    sentence:
      'change what the temporary instances of stack {stackId} start from',
    consequence:
      'How long the next ones last and what they may reach when nobody says otherwise, those Flui makes for pull requests included. Those there are stay as they are.',
    everyTime: {
      asks: asksToOpen,
      consequence:
        'From now on anybody can open the addresses of the next ones without a sign-in when nobody says otherwise, those Flui makes for pull requests included. Those there are stay as they are.',
    },
  })
  @ApiOperation({
    summary: 'Set what the temporary instances of a stack start from',
    description:
      'Replaces it all: what is left out goes back to what Flui does. Whoever makes one can still say otherwise, and the previews of pull requests follow it, except for the hours when their settings have their own. Checked against the limits and the network here, and again each time one is made: one that is no longer allowed is refused then, and never changed in silence. The instances there are stay as they are.',
  })
  @ApiResponse({ status: 200, type: StackDetailResponseDto })
  @ApiResponse({
    status: 409,
    description:
      'The limits allow neither that long a life nor open addresses, or an address cannot be listed',
  })
  set(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('stackId') stackId: string,
    @Body() dto: StackInstanceDefaultsDto,
    @Req() req: Request,
  ): Promise<StackDetailResponseDto> {
    return this.defaults.set(
      req.user as AuthenticatedUser,
      projectId,
      stackId,
      dto,
    );
  }
}
