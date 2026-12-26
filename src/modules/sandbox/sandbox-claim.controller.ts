import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Optional,
  Post,
  Req,
} from '@nestjs/common';
import { SandboxTrialLedger } from './trial/sandbox-trial-ledger';
import {
  SANDBOX_SPACE,
  SandboxSpaceReader,
} from './services/sandbox-space.reader';
import {
  SandboxSpaceDto,
  SandboxSpaceEstimateDto,
  SandboxSpaceVulnerabilitiesDto,
} from './dto/sandbox-space.dto';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { SANDBOX_CONFIG, SandboxConfig } from './sandbox.config';
import { SandboxReserveService } from './services/sandbox-reserve.service';
import { SandboxSessionDto } from './dto/sandbox-session.dto';
import { SandboxEntryService } from './services/sandbox-entry.service';
import { SandboxTenantEntity } from './entities/sandbox-tenant.entity';
import { trialExcludedCatalog } from './constants/sandbox-catalog';
import {
  SANDBOX_GUEST_REQUEST,
  SandboxGuestRequest,
} from './guards/sandbox-fence.guard';
import { SandboxSleepService } from './services/sandbox-sleep.service';
import { SANDBOX_ACTIVITY, SandboxActivity } from './gate/sandbox-activity';

/**
 * A guest arrives by signing in, and gets an area at their first deploy (see
 * `SandboxSlotGateService`). What is left here is the one read the interface
 * needs: the area the caller holds, and how long it has.
 */
@ApiTags('Sandbox')
@Controller('sandbox')
export class SandboxClaimController {
  constructor(
    private readonly reserve: SandboxReserveService,
    private readonly entry: SandboxEntryService,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
    @Inject(SANDBOX_ACTIVITY) private readonly activity: SandboxActivity,
    @Optional() private readonly trials?: SandboxTrialLedger,
    @Optional()
    @Inject(SANDBOX_SPACE)
    private readonly space?: SandboxSpaceReader,
    @Optional() private readonly sleep?: SandboxSleepService,
  ) {}

  /**
   * "Keep my apps": an action like any other, so it moves the guest's
   * applications' deadline the way deploying would, never beyond their
   * longest lifetime.
   */
  @Post('keep')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Keep the applications in your demo space for longer',
  })
  @ApiResponse({ status: 200, type: SandboxSessionDto })
  async keep(@Req() req: Request): Promise<SandboxSessionDto> {
    const user = req.user as AuthenticatedUser | undefined;
    if (user?.userId) await this.activity.touch(user.userId);
    const session = await this.session(req);
    if (!session) throw new NotFoundException('You are not a demo guest');
    return session;
  }

  @Post('wake')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start the applications of your demo space again after it slept',
    description:
      'Starts what going to sleep stopped, databases first. Does nothing to a space that is awake.',
  })
  @ApiResponse({ status: 200, type: SandboxSessionDto })
  async wake(@Req() req: Request): Promise<SandboxSessionDto> {
    const user = req.user as AuthenticatedUser | undefined;
    if (user?.userId) await this.sleep?.wakeOf(user.userId);
    const session = await this.session(req);
    if (!session) throw new NotFoundException('You are not a demo guest');
    return session;
  }

  @Get('session')
  @ApiOperation({
    summary: 'Whether the caller is a demo guest, and the area they hold',
    description:
      'Answers 200 with an empty body to anyone who is not a demo guest: every signed-in page asks, and not being a guest is an answer, not an error. A guest who has only looked around gets hasArea: false; their first deploy takes an area.',
  })
  @ApiResponse({ status: 200, type: SandboxSessionDto })
  async session(@Req() req: Request): Promise<SandboxSessionDto | null> {
    const guest = (req as Request & SandboxGuestRequest)[SANDBOX_GUEST_REQUEST];
    if (guest === undefined) return null;
    const user = req.user as AuthenticatedUser | undefined;
    const tenant = user?.userId
      ? await this.reserve.findActiveForUser(user.userId)
      : null;
    const visitor = guest.visitor === true;
    const trial =
      user?.userId && !visitor && this.trials
        ? await this.trials.sessionView(user.userId, user.email ?? null)
        : null;
    return { ...this.toSession(tenant, visitor), trial };
  }

  @Get('space')
  @ApiOperation({
    summary:
      'The caller\u2019s own space in the demo: what it may use, what it uses, and where it runs',
    description:
      'Answers 200 with an empty body to anyone who is not a demo guest. Where it runs is told by provider and region only; the cluster\u2019s machines and load are the installation\u2019s.',
  })
  @ApiResponse({ status: 200, type: SandboxSpaceDto })
  async spaceOf(@Req() req: Request): Promise<SandboxSpaceDto | null> {
    const guest = (req as Request & SandboxGuestRequest)[SANDBOX_GUEST_REQUEST];
    if (guest === undefined || !this.space) return null;
    return this.space.view(guest.userId);
  }

  @Get('space/vulnerabilities')
  @ApiOperation({
    summary:
      'Known vulnerabilities of the images the caller\u2019s own space runs',
    description:
      'Read from the same feed as the installation\u2019s security page, cut to the caller\u2019s own space. An image built from your own source is never in the feed and comes back not assessed.',
  })
  @ApiResponse({ status: 200, type: SandboxSpaceVulnerabilitiesDto })
  async vulnerabilitiesOf(
    @Req() req: Request,
  ): Promise<SandboxSpaceVulnerabilitiesDto | null> {
    const guest = (req as Request & SandboxGuestRequest)[SANDBOX_GUEST_REQUEST];
    if (guest === undefined || guest.visitor || !this.space) return null;
    return this.space.vulnerabilities(guest.userId);
  }

  @Get('space/estimate')
  @ApiOperation({
    summary:
      'What the caller\u2019s applications would cost on a Flui of their own',
    description:
      'Flui itself plus what the applications ask for today, and the cheapest server of each provider that holds it, at list price excluding VAT. A provider whose prices this installation cannot read comes back unpriced.',
  })
  @ApiResponse({ status: 200, type: SandboxSpaceEstimateDto })
  async estimateOf(
    @Req() req: Request,
  ): Promise<SandboxSpaceEstimateDto | null> {
    const guest = (req as Request & SandboxGuestRequest)[SANDBOX_GUEST_REQUEST];
    if (guest === undefined || guest.visitor || !this.space) return null;
    return this.space.estimate(guest.userId);
  }

  private toSession(
    tenant: SandboxTenantEntity | null,
    visitor: boolean,
  ): SandboxSessionDto {
    const expiresAt = tenant?.expiresAt ?? null;
    return {
      hasArea: tenant !== null,
      visitor,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
      secondsRemaining: expiresAt
        ? Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000))
        : 0,
      ttlHours: this.config.ttlHours,
      workloadTtlHours: this.config.workloadTtlHours,
      appsKeptUntil: appsKeptUntil(tenant, this.config.workloadIdleMs),
      asleepSince: tenant?.asleepSince?.toISOString() ?? null,
      loginUrl: this.entry.origin,
      catalogExcluded: trialExcludedCatalog(),
    };
  }
}

/**
 * How long the guest's applications stay if the guest does nothing more: the
 * last action plus the idle allowance. Every action, "Keep my apps" included,
 * moves it; it is what the banner states after the click.
 */
export function appsKeptUntil(
  tenant: Pick<SandboxTenantEntity, 'lastActiveAt' | 'claimedAt'> | null,
  idleMs: number,
): string | null {
  const since = tenant?.lastActiveAt ?? tenant?.claimedAt ?? null;
  return since ? new Date(since.getTime() + idleMs).toISOString() : null;
}
