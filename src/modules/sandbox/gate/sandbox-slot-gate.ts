import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  Module,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository, TypeOrmModule } from '@nestjs/typeorm';
import { SandboxVisitorLoginClientEntity } from '../entities/sandbox-visitor-login-client.entity';
import { SandboxVisitorEntity } from '../entities/sandbox-visitor.entity';
import { IsNull, LessThan, Not, Repository } from 'typeorm';
import { SandboxSeatLimit } from './sandbox-seat-limit';
import { type SandboxSeats, seatsTaken } from './sandbox-seats';
import { SandboxWaitlistEntity } from '../entities/sandbox-waitlist.entity';
import { isPlaceholderEmail } from '../../auth/utils/placeholder-email.util';
import { ProjectEntity } from '../../projects/entities/project.entity';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../entities/sandbox-tenant.entity';
import {
  SANDBOX_CONFIG,
  SandboxConfig,
  isRefusedEmail,
  loadSandboxConfig,
} from '../sandbox.config';
import { IamRoleBindingEntity } from '../../iam/entities/iam-role-binding.entity';
import {
  SANDBOX_GUEST_ENROLMENT,
  SandboxGuestEnrolmentService,
} from './sandbox-guest-enrolment';
import { SANDBOX_ACTIVITY, SandboxActivityService } from './sandbox-activity';
import { INSTALL_FLUI_URL, signInRequired } from '../constants/sandbox-visitor';
import {
  SandboxTrialEntity,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { SandboxRemovedGuestEntity } from '../entities/sandbox-removed-guest.entity';
import { SandboxTrialLedger } from '../trial/sandbox-trial-ledger';

export const SANDBOX_SLOT_GATE = 'SANDBOX_SLOT_GATE';

/** Where a guest's work may go. Asked before anything a guest creates is written. */
export interface SandboxSlotGate {
  assertCanCreate(
    userId: string,
    clusterId: string | undefined,
    email?: string | null,
    visitor?: boolean,
  ): Promise<void>;
  /** End the person's area now; the reaper takes it apart on its next pass. */
  releaseAreaOf(userId: string): Promise<void>;
}

export const SANDBOX_CLUSTER_FORBIDDEN_CODE = 'SANDBOX_CLUSTER_NOT_OWNED';
export const SANDBOX_CLOSED_CODE = 'SANDBOX_CLOSED';
export const SANDBOX_FULL_CODE = 'SANDBOX_FULL';
export const SANDBOX_BUILDING_CODE = 'SANDBOX_BUILDING';
export const SANDBOX_EMAIL_REFUSED_CODE = 'SANDBOX_EMAIL_REFUSED';
export const SANDBOX_INVITATION_EXPIRED_CODE = 'SANDBOX_INVITATION_EXPIRED';

export function invitationExpiredMessage(requestUrl: string | null): string {
  return requestUrl
    ? `Your invitation has expired, so its space went to somebody else. Ask for a new one at ${requestUrl}.`
    : 'Your invitation has expired, so its space went to somebody else. Ask the team that runs this demo for a new one.';
}

export const WAITLISTED_MESSAGE =
  'You are on the waiting list: every space is in use, and an invitation reaches you by email when one is free. You can keep looking around.';

export function closedMessage(requestUrl: string | null): string {
  if (!requestUrl) {
    return `This demo is read-only. Install Flui on your own server: ${INSTALL_FLUI_URL}`;
  }
  return `Deploying in this demo needs an invitation. Ask for one at ${requestUrl}: it arrives by email, and works with any account you sign in with. Or install Flui on your own server: ${INSTALL_FLUI_URL}`;
}

/**
 * The door to a guest's own area. Looking around costs nothing and needs no
 * area; the first thing a guest deploys takes one, if there is one to take.
 * A paused demo still lets in the people the owner invited, within the
 * number of areas.
 *
 * Kept in its own small module so that the creation path can ask it without
 * the applications module depending on the sandbox module, which depends on
 * the applications module. For the same reason it hands out areas the
 * reserve has already built and never builds one itself.
 */
@Injectable()
export class SandboxSlotGateService implements SandboxSlotGate {
  private readonly logger = new Logger(SandboxSlotGateService.name);

  constructor(
    @InjectRepository(SandboxTenantEntity)
    private readonly tenants: Repository<SandboxTenantEntity>,
    @InjectRepository(ProjectEntity)
    private readonly projects: Repository<ProjectEntity>,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
    @InjectRepository(SandboxWaitlistEntity)
    private readonly waitlist: Repository<SandboxWaitlistEntity>,
    @Optional() private readonly trials?: SandboxTrialLedger,
    @Optional() private readonly limit?: SandboxSeatLimit,
  ) {}

  private closedTo(trial: SandboxTrialEntity | null): ForbiddenException {
    const page = this.config.trial?.requestUrl ?? null;
    if (trial?.invitedAt) {
      return new ForbiddenException({
        statusCode: 403,
        code: SANDBOX_INVITATION_EXPIRED_CODE,
        message: invitationExpiredMessage(page),
        requestUrl: page,
      });
    }
    const waitlisted = trial?.state === SandboxTrialState.WAITLISTED;
    const requestUrl = waitlisted ? null : page;
    return new ForbiddenException({
      statusCode: 403,
      code: SANDBOX_CLOSED_CODE,
      message: waitlisted ? WAITLISTED_MESSAGE : closedMessage(requestUrl),
      requestUrl,
    });
  }

  async assertCanCreate(
    userId: string,
    clusterId: string | undefined,
    email?: string | null,
    visitor = false,
  ): Promise<void> {
    if (visitor) throw signInRequired();

    const trial = (await this.trials?.ensureFor(userId, email ?? null)) ?? null;
    this.trials?.assertOpen(trial);
    const invited = this.trials?.stands(trial) ?? false;

    const held = await this.tenants.findOne({
      where: { userId, state: SandboxTenantState.CLAIMED },
    });
    if (held) {
      if (held.clusterId !== clusterId) throw this.notOwned(clusterId);
      return;
    }

    if (!this.config.acceptingClaims && !invited) {
      throw this.closedTo(trial);
    }
    if (!clusterId || clusterId !== this.config.clusterId) {
      throw this.notOwned(clusterId);
    }
    if (isRefusedEmail(email, this.config.refusedEmailDomains)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: SANDBOX_EMAIL_REFUSED_CODE,
        message:
          'Deploying in the demo needs a permanent email address. You can keep looking around.',
      });
    }

    await this.assertRoom(userId, email ?? null, invited);
    if (await this.takeReady(clusterId, userId, email ?? null, trial)) return;

    throw new ServiceUnavailableException({
      statusCode: 503,
      code: SANDBOX_BUILDING_CODE,
      message: 'Your space is being prepared. Try again in a minute.',
    });
  }

  private async assertRoom(
    userId: string,
    email: string | null,
    invited: boolean,
  ): Promise<void> {
    const now = new Date();
    const mine = await this.waitlist.findOne({ where: { userId } });
    const offeredToMe =
      !!mine?.offerExpiresAt && mine.offerExpiresAt.getTime() > now.getTime();
    if (!offeredToMe) {
      const seats = await this.seats(now, userId);
      // An invitation already holds its space; everybody else counts them all.
      const taken =
        seats.occupied + seats.offered + (invited ? 0 : seats.invited);
      const most = (await this.limit?.now()) ?? this.config.maxSlots;
      if (taken >= most) {
        throw await this.full(userId, email, mine);
      }
    }
  }

  private async takeReady(
    clusterId: string,
    userId: string,
    email: string | null,
    trial: SandboxTrialEntity | null,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = await this.tenants.findOne({
        where: {
          state: SandboxTenantState.READY,
          clusterId,
          projectId: Not(IsNull()),
        },
        order: { createdAt: 'ASC' },
      });
      if (!candidate) return false;
      if (await this.take(candidate, userId, email, trial)) {
        await this.waitlist.delete({ userId });
        return true;
      }
    }
    return false;
  }

  private seats(now: Date, asking: string): Promise<SandboxSeats> {
    return seatsTaken(
      {
        tenants: this.tenants,
        waitlist: this.waitlist,
        trials: this.trials?.rows ?? null,
      },
      this.config.trial?.inviteMs ?? 0,
      now,
      asking,
    );
  }

  /**
   * One conditional update decides who gets the area, so two first deploys
   * at once never share one. The project becomes the guest's personal one,
   * which is where their applications are placed from then on.
   */
  private async take(
    area: SandboxTenantEntity,
    userId: string,
    email: string | null,
    trial: SandboxTrialEntity | null = null,
  ): Promise<boolean> {
    // An area built before areas were projects has none to hand over, and an
    // update with no id is an update of every project nobody owns.
    if (!area.projectId) return false;
    const now = new Date();
    const expiresAt =
      trial && this.trials
        ? this.trials.areaDeadlineFor(trial, now)
        : new Date(now.getTime() + this.config.ttlMs);
    const result = await this.tenants
      .createQueryBuilder()
      .update(SandboxTenantEntity)
      .set({
        state: SandboxTenantState.CLAIMED,
        userId,
        email,
        claimedAt: now,
        expiresAt,
      })
      .where('id = :id AND state = :ready', {
        id: area.id,
        ready: SandboxTenantState.READY,
      })
      .execute();
    if (result.affected !== 1) return false;

    try {
      await this.projects.update(
        { id: area.projectId, ownerUserId: IsNull() },
        { ownerUserId: userId },
      );
    } catch (error) {
      await this.tenants.update(area.id, {
        state: SandboxTenantState.READY,
        userId: null,
        email: null,
        claimedAt: null,
        expiresAt: null,
      });
      throw error;
    }
    if (trial && this.trials) await this.trials.start(trial, now);
    this.logger.log(`Area ${area.namespace} handed to ${userId}`);
    return true;
  }

  /**
   * Every space is in use: the guest joins the waiting list, once, and is told
   * where they stand. They keep looking around meanwhile.
   */
  private async full(
    userId: string,
    email: string | null,
    mine: SandboxWaitlistEntity | null,
  ): Promise<ServiceUnavailableException> {
    let entry = mine;
    if (!entry) {
      try {
        entry = await this.waitlist.save(
          this.waitlist.create({ userId, email }),
        );
      } catch {
        entry = await this.waitlist.findOne({ where: { userId } });
      }
    }
    const ahead = entry
      ? await this.waitlist.count({
          where: { createdAt: LessThan(entry.createdAt) },
        })
      : 0;
    const reachable = !!email && !isPlaceholderEmail(email);
    return new ServiceUnavailableException({
      statusCode: 503,
      code: SANDBOX_FULL_CODE,
      position: ahead + 1,
      message:
        `Every demo space is in use right now. You are number ${ahead + 1} on the waiting list` +
        (reachable
          ? '; we will email you when a space is free for you.'
          : '; try again later.') +
        ' You can keep looking around meanwhile.',
    });
  }

  async releaseAreaOf(userId: string): Promise<void> {
    await this.tenants.update(
      { userId, state: SandboxTenantState.CLAIMED },
      { expiresAt: new Date() },
    );
    await this.waitlist.delete({ userId });
  }

  private notOwned(clusterId: string | undefined): ForbiddenException {
    return new ForbiddenException({
      statusCode: 403,
      code: SANDBOX_CLUSTER_FORBIDDEN_CODE,
      message:
        'A demo guest can only create applications on the cluster of the demo.',
      clusterId: clusterId ?? null,
    });
  }
}

@Module({
  imports: [
    TypeOrmModule.forFeature([
      SandboxTenantEntity,
      SandboxWaitlistEntity,
      IamRoleBindingEntity,
      ProjectEntity,
      SandboxVisitorEntity,
      SandboxVisitorLoginClientEntity,
      SandboxTrialEntity,
      SandboxRemovedGuestEntity,
    ]),
  ],
  providers: [
    { provide: SANDBOX_CONFIG, useFactory: () => loadSandboxConfig() },
    SandboxTrialLedger,
    SandboxSeatLimit,
    SandboxSlotGateService,
    { provide: SANDBOX_SLOT_GATE, useExisting: SandboxSlotGateService },
    SandboxGuestEnrolmentService,
    {
      provide: SANDBOX_GUEST_ENROLMENT,
      useExisting: SandboxGuestEnrolmentService,
    },
    SandboxActivityService,
    { provide: SANDBOX_ACTIVITY, useExisting: SandboxActivityService },
  ],
  exports: [
    SANDBOX_SLOT_GATE,
    SANDBOX_GUEST_ENROLMENT,
    SANDBOX_ACTIVITY,
    SandboxTrialLedger,
    SandboxSeatLimit,
  ],
})
export class SandboxGateModule {}
