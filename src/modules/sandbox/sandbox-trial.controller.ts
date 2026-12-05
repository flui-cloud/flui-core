import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { SandboxTrialService } from './services/sandbox-trial.service';
import { endOfDay } from './trial/sandbox-trial.rules';
import {
  EndSandboxTrialDto,
  ExtendSandboxTrialDto,
  InviteSandboxTrialDto,
  SandboxTrialDto,
  SandboxTrialInvitationResultDto,
} from './dto/sandbox-trial.dto';

const REF_PARAM = {
  name: 'ref',
  description: 'Email address, trial id or user id',
};

/**
 * The trials of the demo's guests. Reading them is part of running the demo;
 * changing who gets how much time is the owner's alone.
 */
@ApiTags('Sandbox')
@Controller('sandbox/trials')
export class SandboxTrialController {
  constructor(private readonly trials: SandboxTrialService) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.SANDBOX_OPERATE)
  @ApiOperation({
    summary: 'Every trial: who, how long, how much is left, and its space',
    description:
      'Newest first. `endNotice: pending` on an ended trial means its end could not be mailed yet, and its space is kept until it is.',
  })
  @ApiResponse({ status: 200, type: SandboxTrialDto, isArray: true })
  list(): Promise<SandboxTrialDto[]> {
    return this.trials.list();
  }

  @Post('invitations')
  @HttpCode(HttpStatus.OK)
  @RequirePermission(IAM_PERMISSION.SANDBOX_TRIALS)
  @ApiOperation({
    summary: 'Invite a person to a trial',
    description:
      'Keyed by the address: the person signs in with it, by any provider, and finds the trial waiting. Its days start at their first deploy. An address whose trial already started is refused with 409; extend that one instead.',
  })
  @ApiResponse({ status: 200, type: SandboxTrialInvitationResultDto })
  invite(
    @Body() body: InviteSandboxTrialDto,
    @Req() req: Request,
  ): Promise<SandboxTrialInvitationResultDto> {
    return this.trials.invite(body, actor(req));
  }

  @Post(':ref/extend')
  @HttpCode(HttpStatus.OK)
  @RequirePermission(IAM_PERMISSION.SANDBOX_TRIALS)
  @ApiOperation({
    summary: 'Give a trial more time',
    description:
      'Either `days`, added to the later of the current end and now, or `until`, a new end. A trial in its grace period becomes active again and its stopped applications start.',
  })
  @ApiParam(REF_PARAM)
  @ApiResponse({ status: 200, type: SandboxTrialDto })
  extend(
    @Param('ref') ref: string,
    @Body() body: ExtendSandboxTrialDto,
    @Req() req: Request,
  ): Promise<SandboxTrialDto> {
    return this.trials.extend(
      ref,
      { days: body.days, until: endOfDay(body.until) },
      actor(req),
      body.note,
    );
  }

  @Post(':ref/end')
  @HttpCode(HttpStatus.OK)
  @RequirePermission(IAM_PERMISSION.SANDBOX_TRIALS)
  @ApiOperation({
    summary: 'End a trial now',
    description:
      'The same end the clock would bring: applications stopped, the space kept for the grace period, the person mailed.',
  })
  @ApiParam(REF_PARAM)
  @ApiResponse({ status: 200, type: SandboxTrialDto })
  end(
    @Param('ref') ref: string,
    @Body() body: EndSandboxTrialDto,
    @Req() req: Request,
  ): Promise<SandboxTrialDto> {
    return this.trials.end(ref, actor(req), body?.note);
  }
}

function actor(req: Request): string | null {
  return (req.user as AuthenticatedUser | undefined)?.userId ?? null;
}
