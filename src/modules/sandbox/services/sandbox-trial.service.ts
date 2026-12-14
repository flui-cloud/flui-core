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
import { In, IsNull, LessThanOrEqual, MoreThan, Repository } from 'typeorm';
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
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { AppManagementService } from '../../applications/services/app-management.service';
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
  postponed: number;
}

/**
 * The operator's side of the trials, and the pass that keeps them: reminders
 * before the end, the end itself, and the mail that has to arrive before an
 * ended trial's applications may be deleted.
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
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly apps: AppManagementService,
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
        this.graceMs,
        now,
      ),
    );
  }

  async invite(
    input: { email: string; early?: boolean; days?: number; note?: string },
    byUserId: string | null,
    now = new Date(),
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
    Object.assign(trial, {
      cohort,
      days,
      invitedBy: byUserId,
      invitedAt: now,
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
    if (wasEnded) {
      await this.startApps(trial.stoppedAppIds);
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

  async runPass(now = new Date()): Promise<TrialPassSummary> {
    const summary: TrialPassSummary = {
      reminded: 0,
      ended: 0,
      noticed: 0,
      postponed: 0,
    };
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
      where: { state: SandboxTrialState.ENDED, endNoticeAt: IsNull() },
    });
    for (const trial of unnoticed) {
      const outcome = await this.deliverEndNotice(trial, now);
      if (outcome === 'sent') summary.noticed += 1;
      if (outcome === 'postponed') summary.postponed += 1;
    }
    return summary;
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
    const stopped = await this.stopApps(trial.userId);
    trial.stoppedAppIds = [
      ...new Set([...(trial.stoppedAppIds ?? []), ...stopped]),
    ];
    const saved = await this.trials.save(trial);
    await this.alignArea(saved);
    this.logger.log(
      `Trial ${saved.id} ended; ${stopped.length} application(s) stopped`,
    );
    return saved;
  }

  /**
   * The end mail has to arrive before anything is deleted. Until it does, the
   * area's deadline moves so that at least a day is left after a delivery. An
   * address nobody can mail is not waited for: the screen told them already.
   */
  private async deliverEndNotice(
    trial: SandboxTrialEntity,
    now: Date,
  ): Promise<'sent' | 'postponed' | 'unreachable'> {
    const to = await this.reachableEmail(trial);
    if (!to || !trial.endsAt) return 'unreachable';
    const area = trial.userId
      ? await this.reserve.findActiveForUser(trial.userId)
      : null;
    const keptUntil = new Date(
      Math.max(
        areaDeadline(trial.endsAt, this.graceMs).getTime(),
        area?.expiresAt?.getTime() ?? 0,
        now.getTime() + DAY_MS,
      ),
    );
    const sent = await this.notices.trialEnded({
      to,
      keptUntil,
      dashboardUrl: this.entry.origin,
    });
    if (sent) {
      trial.endNoticeAt = now;
      await this.trials.save(trial);
      if (area && (area.expiresAt?.getTime() ?? 0) < keptUntil.getTime()) {
        await this.reserve.setDeadline(area.id, keptUntil);
      }
      return 'sent';
    }
    const floor = now.getTime() + DAY_MS;
    if (area && (area.expiresAt?.getTime() ?? 0) < floor) {
      await this.reserve.setDeadline(area.id, new Date(floor));
      this.logger.warn(
        `The end of trial ${trial.id} could not be mailed; its area stays one more day`,
      );
    }
    return 'postponed';
  }

  private async stopApps(userId: string | null): Promise<string[]> {
    const apps = await this.appsOf(userId);
    const stopped: string[] = [];
    for (const app of apps) {
      if (app.status === ApplicationStatus.STOPPED) continue;
      try {
        await this.apps.stop(app.id);
        stopped.push(app.id);
      } catch (error) {
        this.logger.warn(`Could not stop ${app.id}: ${msg(error)}`);
      }
    }
    return stopped;
  }

  private async startApps(ids: string[]): Promise<void> {
    for (const id of ids ?? []) {
      await this.apps.start(id).catch((error: unknown) => {
        this.logger.warn(`Could not start ${id} again: ${msg(error)}`);
      });
    }
  }

  private async appsOf(userId: string | null): Promise<ApplicationEntity[]> {
    if (!userId) return [];
    const area = await this.reserve.findActiveForUser(userId);
    if (!area) return [];
    return this.applications.find({
      where: {
        clusterId: area.clusterId,
        k8sNamespace: area.namespace,
        deletedAt: IsNull(),
      },
      select: { id: true, status: true },
    });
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
    kind: 'extend' | 'end' | 'invite',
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
      this.graceMs,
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
