import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { SANDBOX_CONFIG, SandboxConfig } from './sandbox.config';
import { assertRequestToken } from './trial/sandbox-trial-request-token';
import { SandboxTrialService } from './services/sandbox-trial.service';
import { SandboxTrialRequestsService } from './services/sandbox-trial-requests.service';
import { DAY_MS, endOfDay } from './trial/sandbox-trial.rules';
import {
  EndSandboxTrialDto,
  ExtendSandboxTrialDto,
  InviteSandboxTrialDto,
  RedeemSandboxTrialInvitationDto,
  RequestSandboxTrialDto,
  SandboxTrialDto,
  SandboxTrialInvitationResultDto,
  SandboxTrialRedemptionDto,
  SandboxTrialRequestResultDto,
  SandboxTrialSpacesDto,
  SuspendSandboxTrialDto,
} from './dto/sandbox-trial.dto';
import {
  SANDBOX_GUEST_REQUEST,
  SandboxGuestRequest,
} from './guards/sandbox-fence.guard';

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
  constructor(
    private readonly trials: SandboxTrialService,
    private readonly requests: SandboxTrialRequestsService,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
  ) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.SANDBOX_OPERATE)
  @ApiOperation({
    summary: 'Every trial: who, how long, how much is left, and its space',
    description:
      'Newest first. `closedAt` on an ended trial means its space and its account were confirmed deleted.',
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

  @Post('requests')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Invite a person who asked for a trial, on behalf of the trial front door',
    description:
      'For the service that takes trial requests and invites without a person in between. While a space is free the address is invited and the space kept for it; otherwise it joins the waiting list and is invited when one is free. The service proves itself with the trial request token (Settings › Demo, `flui sandbox requests`, or `SANDBOX_TRIAL_REQUEST_TOKEN`) as a bearer token and can do nothing else: no length of its own, no extension, no end. Answers 404 while no token is configured, and 409 when the address already has a trial running.',
  })
  @ApiResponse({ status: 200, type: SandboxTrialRequestResultDto })
  async request(
    @Body() body: RequestSandboxTrialDto,
    @Headers('authorization') authorization?: string,
  ): Promise<SandboxTrialRequestResultDto> {
    assertRequestToken(this.config.trial.requestTokenHash, authorization);
    return this.requests.request({ email: body.email, note: body.note });
  }

  @Get('requests/spaces')
  @Public()
  @ApiOperation({
    summary: 'Whether a trial asked for now would start with an invitation',
    description:
      'For the service that takes trial requests, with the same token as `POST /sandbox/trials/requests`. Says free or full, never how many.',
  })
  @ApiResponse({ status: 200, type: SandboxTrialSpacesDto })
  async spaces(
    @Headers('authorization') authorization?: string,
  ): Promise<SandboxTrialSpacesDto> {
    const { trial } = this.config;
    assertRequestToken(trial.requestTokenHash, authorization);
    const free = this.config.enabled && (await this.requests.spacesFree()) > 0;
    return {
      spaces: free ? 'free' : 'full',
      trialDays: trial.days,
      invitationDays: Math.round(trial.inviteMs / DAY_MS),
    };
  }

  @Post('invitations/redeem')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Take up the trial an invitation link was sent for',
    description:
      'For the signed-in account, whatever address it signed in with: the code in the link is what ties the trial to it. Answers 404 for an unknown code, 410 when another account already took it up, and 409 when this account already has a trial running.',
  })
  @ApiResponse({ status: 200, type: SandboxTrialRedemptionDto })
  redeem(
    @Body() body: RedeemSandboxTrialInvitationDto,
    @Req() req: Request,
  ): Promise<SandboxTrialRedemptionDto> {
    const userId = actor(req);
    const guest = (req as Request & SandboxGuestRequest)[SANDBOX_GUEST_REQUEST];
    if (!userId || guest?.visitor === true) {
      throw new ForbiddenException({
        code: 'TRIAL_INVITATION_SIGN_IN',
        message:
          'Sign in to take up the invitation, with GitHub, Google or a password.',
      });
    }
    return this.trials.redeem(userId, body.code);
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

  @Post(':ref/suspend')
  @HttpCode(HttpStatus.OK)
  @RequirePermission(IAM_PERMISSION.SANDBOX_TRIALS)
  @ApiOperation({
    summary: 'Stop a guest at once',
    description:
      'Applications stopped, keys revoked, and nothing can be changed or deployed until the trial is resumed. The guest still signs in and reads the reason. The clock of the trial runs on.',
  })
  @ApiParam(REF_PARAM)
  @ApiResponse({ status: 200, type: SandboxTrialDto })
  suspend(
    @Param('ref') ref: string,
    @Body() body: SuspendSandboxTrialDto,
    @Req() req: Request,
  ): Promise<SandboxTrialDto> {
    return this.trials.suspend(ref, body.reason, actor(req));
  }

  @Post(':ref/resume')
  @HttpCode(HttpStatus.OK)
  @RequirePermission(IAM_PERMISSION.SANDBOX_TRIALS)
  @ApiOperation({
    summary: 'Open a suspended trial again',
    description:
      'Its applications start again. Keys revoked by the suspension do not come back.',
  })
  @ApiParam(REF_PARAM)
  @ApiResponse({ status: 200, type: SandboxTrialDto })
  resume(
    @Param('ref') ref: string,
    @Req() req: Request,
  ): Promise<SandboxTrialDto> {
    return this.trials.resume(ref, actor(req));
  }

  @Post(':ref/end')
  @HttpCode(HttpStatus.OK)
  @RequirePermission(IAM_PERMISSION.SANDBOX_TRIALS)
  @ApiOperation({
    summary: 'End a trial now',
    description:
      'The same end the clock would bring: keys revoked, applications stopped, the space kept for the grace period if there is one, the person mailed.',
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
