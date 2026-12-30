import {
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { RequestWithApiKey } from '../auth/strategies/api-key.strategy';
import {
  carriesAdminReach,
  hasApplicationLimits,
} from '../auth/utils/credential-ceiling.util';
import { actorFromRequest } from '../auth/utils/actor.util';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import { principalFromUser } from '../iam/interfaces/iam.types';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../iam/interfaces/policy-engine.interface';
import {
  BoundaryReviewDto,
  MarkedKnownDto,
  SecurityOverviewDto,
} from './security-overview.dto';
import {
  FULL_SIGHT,
  OverviewSight,
  SecurityOverview,
  sightFrom,
} from './security-overview.core';
import { SecurityOverviewService } from './security-overview.service';
import { NodeAccessService } from './node-access/node-access.service';

/**
 * Two sections meet on this page, so the gate is per block rather than on the
 * route: whoever reaches neither is refused, everybody else gets the blocks of
 * the sections they reach.
 */
@ApiTags('Security')
@ApiBearerAuth()
@Controller('security')
export class SecurityOverviewController {
  constructor(
    private readonly overview: SecurityOverviewService,
    private readonly nodeAccess: NodeAccessService,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
  ) {}

  @Get('overview')
  @ApiOperation({
    summary: 'Where the installation stands on security, block by block',
    description:
      'Exposure: what runs with an exploited or critical vulnerability, and who it waits on — a Flui update, Flui, or a fixed build upstream. Nodes: security updates, pending reboots against the maintenance window, K3s against the release, the SSH certificate authority. Runtime detection is not set up. These three need the infrastructure section. Access: what your agents are granted permanently, access requests waiting, temporary grants in force; it needs the access section. A block the caller may not see is absent. Each block has a state (ok, attention, act, not-set-up) and one line of reason; a cluster that cannot be read is named, never counted as clean. The vulnerability file is cached for an hour; use the check endpoint to re-read it.',
  })
  @ApiOkResponse({ type: SecurityOverviewDto })
  async get(@Req() req: Request): Promise<SecurityOverview> {
    const { userId, sight } = await this.caller(req);
    return this.overview.overview(userId, sight);
  }

  @Post('overview/check')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Re-read the vulnerability file now',
    description:
      'Bypasses the cache and returns the refreshed overview. Reads a public file and changes nothing on the installation.',
  })
  @ApiResponse({ status: 201, type: SecurityOverviewDto })
  async check(@Req() req: Request): Promise<SecurityOverview> {
    const { userId, sight } = await this.caller(req);
    return this.overview.overview(userId, sight, true);
  }

  @Get('boundary-review')
  @ApiOperation({
    summary: 'Applications stored before Flui checked what they may name',
    description:
      'Lists the applications that read a secret that is not theirs, and those with a label only Flui should write. They were saved by an earlier version: Flui now refuses both on a new save, and leaves these for a person to look at. Names only, never a value, and nothing is changed. For administrators; a key with limits is refused.',
  })
  @ApiOkResponse({ type: BoundaryReviewDto })
  async boundaryReview(@Req() req: Request): Promise<BoundaryReviewDto> {
    const user = req.user as AuthenticatedUser | undefined;
    if (hasApplicationLimits(user) || !carriesAdminReach(user)) {
      throw new ForbiddenException('Admin access required');
    }
    return this.overview.boundaries();
  }

  @Post('access/addresses/:id/known')
  @RequireSection('access')
  @ApiOperation({
    summary: 'Mark a sign-in address as known',
    description:
      'Someone signed in to a node with a Flui certificate from a public address its cluster had not seen, and Flui raised an alert. Marking the address known closes that alert, and later sign-ins from it on that cluster are not news. A person with full access to the access section does this; an agent credential is refused.',
  })
  @ApiResponse({ status: 201, type: MarkedKnownDto })
  async markKnown(
    @Req() req: Request,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<MarkedKnownDto> {
    const user = req.user as AuthenticatedUser | undefined;
    if (!user) throw new ForbiddenException('Unauthenticated');
    if (actorFromRequest(req as Request & RequestWithApiKey).kind === 'agent') {
      throw new ForbiddenException(
        'An agent credential cannot mark a sign-in address as known. Ask the person to do it on the Security page.',
      );
    }
    const row = await this.nodeAccess.markKnown(id, user.userId);
    return {
      id: row.id,
      address: row.address,
      known: row.known,
      knownAt: row.knownAt?.toISOString() ?? null,
    };
  }

  private async caller(
    req: Request,
  ): Promise<{ userId: string; sight: OverviewSight }> {
    const user = req.user as AuthenticatedUser | undefined;
    if (!user) throw new ForbiddenException('Unauthenticated');
    const isAgent =
      actorFromRequest(req as Request & RequestWithApiKey).kind === 'agent';
    const sight = user.isAdmin
      ? { ...FULL_SIGHT, canRevoke: !isAgent }
      : sightFrom(
          await this.policy.resolveSectionAccess({
            ...principalFromUser(user),
            isAdmin: false,
          }),
          isAgent,
        );
    if (!sight.infrastructure && !sight.access) {
      throw new ForbiddenException(
        'Section not available: infrastructure or access',
      );
    }
    return { userId: user.userId, sight };
  }
}
