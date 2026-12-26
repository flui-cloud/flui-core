import {
  BadRequestException,
  ConflictException,
  GoneException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  In,
  IsNull,
  LessThanOrEqual,
  MoreThan,
  Not,
  Repository,
} from 'typeorm';
import {
  SandboxTrialCohort,
  SandboxTrialEntity,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { SandboxTrialExtensionEntity } from '../entities/sandbox-trial-extension.entity';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../entities/sandbox-tenant.entity';
import { UserEntity } from '../../auth/entities/user.entity';
import { isPlaceholderEmail } from '../../auth/utils/placeholder-email.util';
import { SANDBOX_CONFIG, SandboxConfig } from '../sandbox.config';
import { SandboxTrialLedger } from '../trial/sandbox-trial-ledger';
import {
  DAY_MS,
  TrialChange,
  areaDeadline,
  cohortDays,
  dueReminder,
  endTrial,
  extendTrial,
  invitationStands,
  remindersAfter,
  trialEmailKey,
} from '../trial/sandbox-trial.rules';
import { trialDto } from '../trial/sandbox-trial-dto';
import { asTrialRequest, trialsOff } from '../trial/sandbox-trial-http';
import {
  invitationLink,
  inviteCodeHash,
  newInviteCode,
} from '../trial/sandbox-trial-invite-code';
import { SandboxNoticeMailService } from './sandbox-notice-mail.service';
import { SandboxEntryService } from './sandbox-entry.service';
import { SandboxReserveService } from './sandbox-reserve.service';
import { SandboxTrialAppsService } from './sandbox-trial-apps.service';
import { SandboxGuestAccountsService } from './sandbox-guest-accounts.service';
import {
  SandboxTrialDto,
  SandboxTrialInvitationResultDto,
  SandboxTrialRedemptionDto,
} from '../dto/sandbox-trial.dto';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TrialPassSummary {
  reminded: number;
  ended: number;
  noticed: number;
}

/** After this the end mail is given up: the screens say it, and nothing waited for it. */
const END_NOTICE_TRIED_MS = 3 * DAY_MS;

/**
 * The operator's side of the trials, and the pass that keeps them: reminders
 * before the end, and the end itself, which shuts every way in and stops the
 * applications whether or not its mail can be delivered.
 */
@Injectable()
export class SandboxTrialService {
  private readonly logger = new Logger(SandboxTrialService.name);

  constructor(
    @InjectRepository(SandboxTrialEntity)
    private readonly trials: Repository<SandboxTrialEntity>,
    @InjectRepository(SandboxTrialExtensionEntity)
    private readonly changes: Repository<SandboxTrialExtensionEntity>,
    @InjectRepository(SandboxTenantEntity)
    private readonly tenants: Repository<SandboxTenantEntity>,
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
    private readonly apps: SandboxTrialAppsService,
    private readonly accounts: SandboxGuestAccountsService,
    private readonly reserve: SandboxReserveService,
    private readonly ledger: SandboxTrialLedger,
    private readonly notices: SandboxNoticeMailService,
    private readonly entry: SandboxEntryService,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
  ) {}

  private get graceMs(): number {
    return this.config.trial.graceMs;
  }

  async list(now = new Date()): Promise<SandboxTrialDto[]> {
    const rows = await this.trials.find({
      order: { createdAt: 'DESC' },
      take: 500,
    });
    const userIds = rows
      .map((r) => r.userId)
      .filter((id): id is string => !!id);
    const [users, areas, counts] = await Promise.all([
      userIds.length
        ? this.users.find({
            where: { id: In(userIds) },
            select: { id: true, email: true, lastSeenAt: true },
          })
        : Promise.resolve([] as UserEntity[]),
      userIds.length
        ? this.tenants.find({
            where: { userId: In(userIds), state: SandboxTenantState.CLAIMED },
          })
        : Promise.resolve([] as SandboxTenantEntity[]),
      this.countChanges(rows.map((r) => r.id)),
    ]);
    return rows.map((t) =>
      trialDto(
        t,
        users.find((u) => u.id === t.userId) ?? null,
        areas.find((a) => a.userId === t.userId) ?? null,
        counts.get(t.id) ?? 0,
        this.config.trial,
        now,
      ),
    );
  }

  async invite(
    input: { email: string; early?: boolean; days?: number; note?: string },
    byUserId: string | null,
    now = new Date(),
    /** Send the link again without giving the invitation more time. */
    again = false,
  ): Promise<SandboxTrialInvitationResultDto> {
    this.assertTrialsOn();
    const key = trialEmailKey(input.email);
    if (!key) {
      throw new BadRequestException({
        code: 'TRIAL_EMAIL_INVALID',
        message: 'An invitation needs a real email address.',
      });
    }
    const existing = await this.trials.findOne({ where: { emailKey: key } });
    if (existing?.startedAt) {
      throw new ConflictException({
        code: 'TRIAL_EXISTS',
        message: `${input.email} already has a trial, started on ${existing.startedAt.toISOString().slice(0, 10)}. Extend it instead.`,
      });
    }
    const cohort =
      input.early || existing?.cohort === SandboxTrialCohort.EARLY
        ? SandboxTrialCohort.EARLY
        : SandboxTrialCohort.STANDARD;
    const days =
      input.days ??
      Math.max(existing?.days ?? 0, cohortDays(cohort, this.config.trial));
    const previousDays = existing?.days ?? 0;

    const trial =
      existing ??
      this.trials.create({
        emailKey: key,
        email: input.email.trim(),
        userId: null,
        state: SandboxTrialState.INVITED,
        remindersSent: [],
        stoppedAppIds: [],
      });
    const code = newInviteCode();
    const invitedAt = again && trial.invitedAt ? trial.invitedAt : now;
    Object.assign(trial, {
      cohort,
      days,
      state: trial.userId
        ? SandboxTrialState.WAITING
        : SandboxTrialState.INVITED,
      invitedBy: byUserId,
      invitedAt,
      note: input.note ?? trial.note ?? null,
      inviteCodeHash: inviteCodeHash(code),
    });
    const saved = await this.trials.save(trial);
    await this.record(saved, 'invite', byUserId, input.note, {
      previousDays,
      previousEndsAt: null,
    });

    const mailed = await this.notices.trialInvitation({
      to: input.email.trim(),
      days,
      validUntil: new Date(invitedAt.getTime() + this.config.trial.inviteMs),
      dashboardUrl: invitationLink(this.entry.origin, code),
    });
    return { trial: await this.dtoOf(saved, now), mailed };
  }

  async redeem(
    userId: string,
    code: string,
  ): Promise<SandboxTrialRedemptionDto> {
    this.assertTrialsOn();
    const hash = inviteCodeHash(code);
    const invited = hash
      ? await this.trials.findOne({ where: { inviteCodeHash: hash } })
      : null;
    if (!invited) {
      throw new NotFoundException({
        code: 'TRIAL_INVITATION_UNKNOWN',
        message:
          'This invitation link is not valid. If you asked more than once, use the link in the latest email.',
      });
    }
    if (invited.userId === userId) return redemption(invited);
    if (invited.userId) {
      throw new GoneException({
        code: 'TRIAL_INVITATION_USED',
        message:
          'This invitation is already tied to another account. Sign in with the account you used the first time.',
      });
    }
    if (!invitationStands(invited, this.config.trial.inviteMs, new Date())) {
      throw new GoneException({
        code: 'TRIAL_INVITATION_EXPIRED',
        message:
          'This invitation has expired. Ask for a new one where you asked the first time.',
      });
    }
    const taken = await this.trials.manager.transaction(async (manager) => {
      const repo = manager.getRepository(SandboxTrialEntity);
      const mine = await repo.findOne({ where: { userId } });
      if (mine?.startedAt) {
        throw new ConflictException({
          code: 'TRIAL_ALREADY_STARTED',
          message:
            'This account already has a trial running, so the invitation is left unused.',
        });
      }
      if (mine) await repo.delete({ id: mine.id });
      invited.userId = userId;
      if (invited.state === SandboxTrialState.INVITED) {
        invited.state = SandboxTrialState.WAITING;
      }
      return repo.save(invited);
    });
    this.logger.log(
      `Trial ${taken.id} taken up by account ${userId} through its invitation link`,
    );
    return redemption(taken);
  }

  async extend(
    ref: string,
    change: TrialChange,
    byUserId: string | null,
    note?: string,
    now = new Date(),
  ): Promise<SandboxTrialDto> {
    this.assertTrialsOn();
    const trial = await this.resolve(ref);
    const before = { previousDays: trial.days, previousEndsAt: trial.endsAt };
    const wasEnded = trial.state === SandboxTrialState.ENDED;
    Object.assign(
      trial,
      asTrialRequest(() => extendTrial(trial, change, now)),
    );
    trial.closedAt = null;
    if (wasEnded && !trial.suspendedAt) {
      await this.apps.start(trial.stoppedAppIds);
      trial.stoppedAppIds = [];
    }
    const saved = await this.trials.save(trial);
    await this.record(saved, 'extend', byUserId, note, before);
    await this.alignArea(saved);
    return this.dtoOf(saved, now);
  }

  async end(
    ref: string,
    byUserId: string | null,
    note?: string,
    now = new Date(),
  ): Promise<SandboxTrialDto> {
    this.assertTrialsOn();
    const trial = await this.resolve(ref);
    const before = { previousDays: trial.days, previousEndsAt: trial.endsAt };
    Object.assign(
      trial,
      asTrialRequest(() => endTrial(trial, now)),
    );
    const saved = await this.finish(trial);
    await this.record(saved, 'end', byUserId, note, before);
    await this.deliverEndNotice(saved, now);
    return this.dtoOf(saved, now);
  }

  /**
   * Stops a guest at once: applications stopped, keys gone, nothing can be
   * changed or deployed. They still sign in and read why. The clock runs on.
   */
  async suspend(
    ref: string,
    reason: string,
    byUserId: string | null,
    now = new Date(),
  ): Promise<SandboxTrialDto> {
    this.assertTrialsOn();
    const trial = await this.resolve(ref);
    if (trial.suspendedAt) return this.dtoOf(trial, now);
    trial.suspendedAt = now;
    trial.suspendedReason = reason.trim();
    // Written before the applications are asked to stop, so nothing new starts meanwhile.
    await this.trials.save(trial);
    if (trial.userId) await this.accounts.revokeKeys(trial.userId);
    await this.stopInto(trial);
    const saved = await this.trials.save(trial);
    await this.record(saved, 'suspend', byUserId, reason, {
      previousDays: trial.days,
      previousEndsAt: trial.endsAt,
    });
    return this.dtoOf(saved, now);
  }

  async resume(
    ref: string,
    byUserId: string | null,
    now = new Date(),
  ): Promise<SandboxTrialDto> {
    this.assertTrialsOn();
    const trial = await this.resolve(ref);
    if (!trial.suspendedAt) return this.dtoOf(trial, now);
    trial.suspendedAt = null;
    trial.suspendedReason = null;
    if (trial.state === SandboxTrialState.ACTIVE) {
      await this.apps.start(trial.stoppedAppIds);
      trial.stoppedAppIds = [];
    }
    const saved = await this.trials.save(trial);
    await this.record(saved, 'resume', byUserId, undefined, {
      previousDays: trial.days,
      previousEndsAt: trial.endsAt,
    });
    return this.dtoOf(saved, now);
  }

  async runPass(now = new Date()): Promise<TrialPassSummary> {
    const summary: TrialPassSummary = { reminded: 0, ended: 0, noticed: 0 };
    if (!this.config.enabled || !this.config.trial.enabled) return summary;

    const running = await this.trials.find({
      where: { state: SandboxTrialState.ACTIVE, endsAt: MoreThan(now) },
    });
    for (const trial of running) {
      if (await this.remind(trial, now)) summary.reminded += 1;
    }

    const over = await this.trials.find({
      where: { state: SandboxTrialState.ACTIVE, endsAt: LessThanOrEqual(now) },
    });
    for (const trial of over) {
      try {
        trial.state = SandboxTrialState.ENDED;
        trial.endedAt = now;
        await this.finish(trial);
        summary.ended += 1;
      } catch (error) {
        this.logger.warn(`Could not end trial ${trial.id}: ${msg(error)}`);
      }
    }

    const unnoticed = await this.trials.find({
      where: {
        state: SandboxTrialState.ENDED,
        endNoticeAt: IsNull(),
        endedAt: MoreThan(new Date(now.getTime() - END_NOTICE_TRIED_MS)),
      },
    });
    for (const trial of unnoticed) {
      if (await this.deliverEndNotice(trial, now)) summary.noticed += 1;
    }
    await this.keepStopped();
    return summary;
  }

  /** Whatever could not be stopped at the end or at a suspension is asked again. */
  private async keepStopped(): Promise<void> {
    const shut = await this.trials.find({
      where: [
        { state: SandboxTrialState.ENDED, closedAt: IsNull() },
        { suspendedAt: Not(IsNull()), closedAt: IsNull() },
      ],
    });
    for (const trial of shut) {
      if (await this.stopInto(trial)) await this.trials.save(trial);
    }
  }

  private async stopInto(trial: SandboxTrialEntity): Promise<number> {
    const stopped = await this.apps.stopAll(trial.userId);
    trial.stoppedAppIds = [
      ...new Set([...(trial.stoppedAppIds ?? []), ...stopped]),
    ];
    return stopped.length;
  }

  private async remind(trial: SandboxTrialEntity, now: Date): Promise<boolean> {
    const due = dueReminder(trial, now, this.config.trial.reminderDays);
    if (due === null || !trial.endsAt) return false;
    const to = await this.reachableEmail(trial);
    if (!to) return false;
    const daysLeft = Math.max(
      1,
      Math.ceil((trial.endsAt.getTime() - now.getTime()) / DAY_MS),
    );
    const mailed = await this.notices.trialReminder({
      to,
      daysLeft,
      endsAt: trial.endsAt,
      graceDays: Math.round(this.graceMs / DAY_MS),
      dashboardUrl: this.entry.origin,
    });
    if (!mailed) return false;
    trial.remindersSent = remindersAfter(
      trial.remindersSent,
      due,
      this.config.trial.reminderDays,
    );
    await this.trials.save(trial);
    return true;
  }

  private async finish(trial: SandboxTrialEntity): Promise<SandboxTrialEntity> {
    // The end stands before anything else is tried: from here nothing new starts.
    await this.trials.save(trial);
    if (trial.userId) await this.accounts.revokeKeys(trial.userId);
    const stopped = await this.stopInto(trial);
    const saved = await this.trials.save(trial);
    await this.alignArea(saved);
    this.logger.log(
      `Trial ${saved.id} ended; ${stopped} application(s) stopped`,
    );
    return saved;
  }

  /** Tried until it is delivered or given up; the end and the removal never wait for it. */
  private async deliverEndNotice(
    trial: SandboxTrialEntity,
    now: Date,
  ): Promise<boolean> {
    const to = await this.reachableEmail(trial);
    if (!to || !trial.endsAt) return false;
    const keptUntil = areaDeadline(trial.endsAt, this.graceMs);
    const sent = await this.notices.trialEnded({
      to,
      keptUntil: keptUntil.getTime() > now.getTime() ? keptUntil : null,
      dashboardUrl: this.entry.origin,
    });
    if (!sent) return false;
    trial.endNoticeAt = now;
    await this.trials.save(trial);
    return true;
  }

  private async alignArea(trial: SandboxTrialEntity): Promise<void> {
    if (!trial.userId || !trial.endsAt) return;
    const area = await this.reserve.findActiveForUser(trial.userId);
    if (!area) return;
    await this.reserve.setDeadline(
      area.id,
      areaDeadline(trial.endsAt, this.graceMs),
    );
  }

  private async reachableEmail(
    trial: SandboxTrialEntity,
  ): Promise<string | null> {
    let email = trial.email;
    if (!email && trial.userId) {
      const user = await this.users
        .findOne({ where: { id: trial.userId }, select: { email: true } })
        .catch(() => null);
      email = user?.email ?? null;
    }
    return email && !isPlaceholderEmail(email) ? email : null;
  }

  private async resolve(ref: string): Promise<SandboxTrialEntity> {
    let trial: SandboxTrialEntity | null = null;
    if (UUID_RE.test(ref)) {
      trial = await this.trials.findOne({
        where: [{ id: ref }, { userId: ref }],
      });
    } else {
      const key = trialEmailKey(ref);
      trial = key
        ? await this.trials.findOne({ where: { emailKey: key } })
        : null;
    }
    if (!trial) throw new NotFoundException(`No trial for "${ref}"`);
    return trial;
  }

  private assertTrialsOn(): void {
    if (!this.config.enabled || !this.config.trial.enabled) throw trialsOff();
  }

  private async record(
    trial: SandboxTrialEntity,
    kind: SandboxTrialExtensionEntity['kind'],
    byUserId: string | null,
    note: string | undefined,
    before: { previousDays: number; previousEndsAt: Date | null },
  ): Promise<void> {
    await this.changes.save(
      this.changes.create({
        trialId: trial.id,
        byUserId,
        kind,
        previousDays: before.previousDays,
        newDays: trial.days,
        previousEndsAt: before.previousEndsAt,
        newEndsAt: trial.endsAt,
        note: note ?? null,
      }),
    );
  }

  private async countChanges(ids: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (ids.length === 0) return counts;
    const rows = await this.changes.find({
      where: { trialId: In(ids) },
      select: { trialId: true },
    });
    for (const row of rows) {
      counts.set(row.trialId, (counts.get(row.trialId) ?? 0) + 1);
    }
    return counts;
  }

  private async dtoOf(
    trial: SandboxTrialEntity,
    now: Date,
  ): Promise<SandboxTrialDto> {
    const [user, area, counts] = await Promise.all([
      trial.userId
        ? this.users.findOne({
            where: { id: trial.userId },
            select: { id: true, email: true, lastSeenAt: true },
          })
        : Promise.resolve(null),
      trial.userId
        ? this.reserve.findActiveForUser(trial.userId)
        : Promise.resolve(null),
      this.countChanges([trial.id]),
    ]);
    return trialDto(
      trial,
      user,
      area,
      counts.get(trial.id) ?? 0,
      this.config.trial,
      now,
    );
  }
}

function msg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function redemption(trial: SandboxTrialEntity): SandboxTrialRedemptionDto {
  return { state: trial.state, days: trial.days };
}
