import { Body, Controller, Get, Put, Req } from '@nestjs/common';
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
import { SECTION } from '../../iam/constants/iam-sections';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import {
  InstanceSettingsDto,
  SetInstanceLimitsDto,
  allowsOpenAddresses,
  instanceSettingsDto,
} from '../dto/instance-limits.dto';
import { StackInstanceSettingsService } from '../services/stack-instance-settings.service';
import { instanceLimitsRisks } from '../dto/stack-risks';

@ApiTags('Stacks')
@ApiBearerAuth()
@Controller('stack-instance-settings')
@RequireSection(SECTION.INFRASTRUCTURE)
export class StackInstanceSettingsController {
  constructor(private readonly settings: StackInstanceSettingsService) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary:
      'How many temporary instances there may be, and how much each may use',
  })
  @ApiResponse({ status: 200, type: InstanceSettingsDto })
  async get(): Promise<InstanceSettingsDto> {
    return instanceSettingsDto(await this.settings.installation());
  }

  @Put()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ActionCycle({
    action: 'PUT /stack-instance-settings',
    risks: instanceLimitsRisks,
    outcome: 'returned',
    sentence: 'change the limits of temporary instances',
    consequence:
      'They apply to the instances asked for from now on, in every project. Those there are keep what they were made with, except the hours after which one falls asleep, which count for them too.',
    everyTime: {
      asks: allowsOpenAddresses,
      consequence:
        'From then on whoever may make a temporary instance can ask for one whose addresses anybody can open, without a sign-in, unless its project says no. Turned off again, those there are stay open until their end.',
    },
  })
  @ApiOperation({
    summary: 'Set the limits of temporary instances for this installation',
    description:
      'Replaces them all: one left out goes back to its default. A project can only be set lower. Instances already made keep the limits they were made with; extending one follows the new ones, and so does falling asleep.',
  })
  @ApiResponse({ status: 200, type: InstanceSettingsDto })
  async set(
    @Body() body: SetInstanceLimitsDto,
    @Req() req: Request,
  ): Promise<InstanceSettingsDto> {
    const user = req.user as AuthenticatedUser | undefined;
    return instanceSettingsDto(
      await this.settings.set(body, user?.userId ?? null),
    );
  }
}
