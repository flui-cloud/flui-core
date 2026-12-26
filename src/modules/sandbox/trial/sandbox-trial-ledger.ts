import { ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import {
  SandboxTrialCohort,
  SandboxTrialEntity,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { SANDBOX_CONFIG, SandboxConfig } from '../sandbox.config';
import { INSTALL_FLUI_URL } from '../constants/sandbox-visitor';
import {
  DAY_MS,
  TrialView,
  areaDeadline,
  invitationStands,
  startTrial,
  trialEmailKey,
  trialView,
} from './sandbox-trial.rules';

export const SANDBOX_TRIAL_ENDED_CODE = 'SANDBOX_TRIAL_ENDED';
export const SANDBOX_TRIAL_SUSPENDED_CODE = 'SANDBOX_TRIAL_SUSPENDED';

export function trialSuspendedException(
  trial: Pick<SandboxTrialEntity, 'suspendedReason'>,
): ForbiddenException {
  const why = trial.suspendedReason ? ` Reason: ${trial.suspendedReason}.` : '';
  return new ForbiddenException({
    statusCode: 403,
    code: SANDBOX_TRIAL_SUSPENDED_CODE,
    message: `The team that runs this demo suspended your trial, and your applications are stopped.${why} Write to them to have it opened again.`,
  });
}

export function trialEndedException(
  trial: Pick<SandboxTrialEntity, 'endsAt'>,
  graceMs: number,
): ForbiddenException {
  const ended = trial.endsAt ? ` on ${day(trial.endsAt)}` : '';
  const kept =
    trial.endsAt && graceMs > 0
      ? ` Your applications stay stopped until ${day(areaDeadline(trial.endsAt, graceMs))}, and you can still read them and download their databases.`
      : '';
  return new ForbiddenException({
    statusCode: 403,
    code: SANDBOX_TRIAL_ENDED_CODE,
    message:
      `Your trial ended${ended}.${kept} ` +
      `To keep going, install Flui on your own server (${INSTALL_FLUI_URL}) or ask the team that runs this demo for more time.`,
  });
}

function day(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/**
 * The one place a trial row is created or attached to a person. Lives beside
 * the slot gate, which starts the clock, so the first deploy needs nothing
 * from the sandbox module.
 */
@Injectable()
export class SandboxTrialLedger {
  private readonly logger = new Logger(SandboxTrialLedger.name);

  constructor(
    @InjectRepository(SandboxTrialEntity)
    private readonly trials: Repository<SandboxTrialEntity>,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
  ) {}

  get enabled(): boolean {
    return this.config.trial.enabled;
  }

  /** Null while trials are off, so nothing counts invitations that mean nothing. */
  get rows(): Repository<SandboxTrialEntity> | null {
    return this.enabled ? this.trials : null;
  }

  forUser(userId: string): Promise<SandboxTrialEntity | null> {
    return this.trials.findOne({ where: { userId } });
  }

  /**
   * The person's trial, made on first need. An address that already has one
   * (an invitation, or the same person signing in another way) hands it to
   * this account rather than starting a second.
   */
  async ensureFor(
    userId: string,
    email: string | null,
    manager?: EntityManager,
  ): Promise<SandboxTrialEntity | null> {
    if (!this.enabled) return null;
    const repo = manager?.getRepository(SandboxTrialEntity) ?? this.trials;
    for (let attempt = 0; attempt < 2; attempt++) {
      const mine = await repo.findOne({ where: { userId } });
      if (mine) return this.keyed(repo, mine, userId, email);
      const key = trialEmailKey(email);
      const shared = key
        ? await repo.findOne({ where: { emailKey: key } })
        : null;
      if (shared) {
        if (shared.userId && shared.userId !== userId) {
          this.logger.log(
            `Trial ${shared.id} moves from account ${shared.userId} to ${userId}: same address`,
          );
        }
        shared.userId = userId;
        if (shared.state === SandboxTrialState.INVITED) {
          shared.state = SandboxTrialState.WAITING;
        }
        return repo.save(shared);
      }
      // A conflict must not raise: enrolment runs this inside the sign-in
      // transaction, and a failed statement there aborts the whole sign-in.
      await repo
        .createQueryBuilder()
        .insert()
        .into(SandboxTrialEntity)
        .values({
          emailKey: key,
          email: key ? (email?.trim() ?? null) : null,
          userId,
          cohort: SandboxTrialCohort.STANDARD,
          days: this.config.trial.days,
          state: SandboxTrialState.WAITING,
          remindersSent: [],
          stoppedAppIds: [],
        })
        .orIgnore()
        .execute();
      const made = await repo.findOne({ where: { userId } });
      if (made) return made;
    }
    return null;
  }

  /**
   * A provider that sends no address at sign-in leaves the trial keyed by
   * account only; the address arrives later with the profile. The trial then
   * takes it, or gives way to the one already waiting for that address, an
   * invitation most often, as long as its own clock has not started.
   */
  private async keyed(
    repo: Repository<SandboxTrialEntity>,
    mine: SandboxTrialEntity,
    userId: string,
    email: string | null,
  ): Promise<SandboxTrialEntity> {
    const key = trialEmailKey(email);
    if (mine.emailKey || !key) return mine;
    const shared = await repo.findOne({ where: { emailKey: key } });
    if (!shared) {
      mine.emailKey = key;
      mine.email = email?.trim() ?? null;
      return repo.save(mine);
    }
    if (mine.startedAt) {
      this.logger.warn(
        `Trial ${mine.id} of account ${userId} started before its address was known; trial ${shared.id} for that address is left as it is`,
      );
      return mine;
    }
    await repo.delete({ id: mine.id });
    shared.userId = userId;
    if (shared.state === SandboxTrialState.INVITED) {
      shared.state = SandboxTrialState.WAITING;
    }
    this.logger.log(
      `Trial ${shared.id} goes to account ${userId} now that its address is known; trial ${mine.id}, made before it was, is dropped`,
    );
    return repo.save(shared);
  }

  /** Refuses whoever may no longer change anything: suspended, or past the end. */
  assertOpen(trial: SandboxTrialEntity | null): void {
    if (!trial) return;
    if (trial.state === SandboxTrialState.ENDED) throw this.ended(trial);
    if (trial.suspendedAt) throw trialSuspendedException(trial);
  }

  stands(trial: SandboxTrialEntity | null, now = new Date()): boolean {
    return !!trial && invitationStands(trial, this.config.trial.inviteMs, now);
  }

  /** The first deploy. Idempotent: a trial already running keeps its end. */
  async start(
    trial: SandboxTrialEntity,
    now = new Date(),
  ): Promise<SandboxTrialEntity> {
    if (trial.startedAt) return trial;
    Object.assign(trial, startTrial(trial, now));
    return this.trials.save(trial);
  }

  /** Where an area handed out now would end: the trial's end plus the grace. */
  areaDeadlineFor(trial: SandboxTrialEntity, now = new Date()): Date {
    const endsAt =
      trial.endsAt ?? new Date(now.getTime() + trial.days * DAY_MS);
    return areaDeadline(endsAt, this.config.trial.graceMs);
  }

  /** What a guest's own screens show: their trial, or the one they would get. */
  async sessionView(
    userId: string,
    email: string | null = null,
    now = new Date(),
  ): Promise<TrialView | null> {
    if (!this.enabled) return null;
    const found = await this.forUser(userId);
    const trial = found
      ? await this.keyed(this.trials, found, userId, email)
      : null;
    return trialView(
      trial ?? {
        state: SandboxTrialState.WAITING,
        cohort: SandboxTrialCohort.STANDARD,
        days: this.config.trial.days,
        startedAt: null,
        endsAt: null,
        endedAt: null,
        remindersSent: [],
        endNoticeAt: null,
      },
      this.config.trial,
      now,
    );
  }

  ended(trial: SandboxTrialEntity): ForbiddenException {
    return trialEndedException(trial, this.config.trial.graceMs);
  }

  async detachUser(userId: string): Promise<void> {
    await this.trials.update({ userId }, { userId: null });
  }
}
