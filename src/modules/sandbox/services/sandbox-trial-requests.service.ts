import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import {
  SandboxTrialCohort,
  SandboxTrialEntity,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { SandboxTenantEntity } from '../entities/sandbox-tenant.entity';
import { SandboxWaitlistEntity } from '../entities/sandbox-waitlist.entity';
import { SANDBOX_CONFIG, SandboxConfig } from '../sandbox.config';
import { SandboxTrialRequestResultDto } from '../dto/sandbox-trial.dto';
import { SandboxSeatLimit } from '../gate/sandbox-seat-limit';
import { seatsTaken } from '../gate/sandbox-seats';
import {
  cohortDays,
  invitationStands,
  trialEmailKey,
} from '../trial/sandbox-trial.rules';
import { SandboxNoticeMailService } from './sandbox-notice-mail.service';
import { SandboxTrialService } from './sandbox-trial.service';

/**
 * People who ask for a trial on their own. While a space is free they are
 * invited at once and the space is kept for them; afterwards they wait, in the
 * order they asked, and are invited as spaces are confirmed free.
 */
@Injectable()
export class SandboxTrialRequestsService {
  private readonly logger = new Logger(SandboxTrialRequestsService.name);
  private answering: Promise<unknown> = Promise.resolve();

  constructor(
    @InjectRepository(SandboxTrialEntity)
    private readonly trials: Repository<SandboxTrialEntity>,
    @InjectRepository(SandboxTenantEntity)
    private readonly tenants: Repository<SandboxTenantEntity>,
    @InjectRepository(SandboxWaitlistEntity)
    private readonly waitlist: Repository<SandboxWaitlistEntity>,
    private readonly invitations: SandboxTrialService,
    private readonly notices: SandboxNoticeMailService,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
    @Optional() private readonly limit?: SandboxSeatLimit,
  ) {}

  /** What a newcomer could take: a space somebody already waits for is not free. */
  async spacesFree(now = new Date()): Promise<number> {
    const queue = await this.trials.count({
      where: { state: SandboxTrialState.WAITLISTED },
    });
    return Math.max(0, (await this.freeSeats(now)) - queue);
  }

  /** One at a time, so two requests at once never take the same last space. */
  request(
    input: { email: string; note?: string },
    now = new Date(),
  ): Promise<SandboxTrialRequestResultDto> {
    return this.inTurn(() => this.answer(input, now));
  }

  /** Invites whoever waited longest, as many as there are spaces. */
  inviteWaiting(now = new Date()): Promise<number> {
    return this.inTurn(async () => {
      const next = await this.trials.find({
        where: { state: SandboxTrialState.WAITLISTED },
        order: { createdAt: 'ASC' },
        take: 20,
      });
      let invited = 0;
      for (const trial of next) {
        if (!trial.email || (await this.freeSeats(now)) <= 0) break;
        await this.invitations.invite({ email: trial.email }, null, now);
        invited += 1;
      }
      if (invited > 0) {
        this.logger.log(`Invited ${invited} person(s) from the waiting list`);
      }
      return invited;
    });
  }

  private async answer(
    input: { email: string; note?: string },
    now: Date,
  ): Promise<SandboxTrialRequestResultDto> {
    const key = trialEmailKey(input.email);
    const known = key
      ? await this.trials.findOne({ where: { emailKey: key } })
      : null;
    const holdsOne =
      !!known && invitationStands(known, this.config.trial.inviteMs, now);
    const first =
      known?.state !== SandboxTrialState.WAITLISTED &&
      (await this.spacesFree(now)) > 0;
    if (!key || known?.startedAt || holdsOne || first) {
      const { mailed } = await this.invitations.invite(
        input,
        null,
        now,
        holdsOne,
      );
      return { state: 'invited', mailed, position: null };
    }
    return this.wait(known, key, input, now);
  }

  private async wait(
    known: SandboxTrialEntity | null,
    key: string,
    input: { email: string; note?: string },
    now: Date,
  ): Promise<SandboxTrialRequestResultDto> {
    if (known?.state === SandboxTrialState.ENDED) {
      throw new ConflictException({
        code: 'TRIAL_EXISTS',
        message: 'This address already had a trial.',
      });
    }
    const joining = known?.state !== SandboxTrialState.WAITLISTED;
    const trial =
      known ??
      this.trials.create({
        emailKey: key,
        userId: null,
        cohort: SandboxTrialCohort.STANDARD,
        days: cohortDays(SandboxTrialCohort.STANDARD, this.config.trial),
        remindersSent: [],
        stoppedAppIds: [],
        createdAt: now,
      });
    Object.assign(trial, {
      email: input.email.trim(),
      state: SandboxTrialState.WAITLISTED,
      invitedAt: null,
      inviteCodeHash: null,
      note: input.note ?? trial.note ?? null,
    });
    const saved = await this.trials.save(trial);
    const ahead = await this.trials.count({
      where: {
        state: SandboxTrialState.WAITLISTED,
        createdAt: LessThan(saved.createdAt),
      },
    });
    const mailed = joining
      ? await this.notices.trialWaiting({ to: input.email.trim() })
      : false;
    return { state: 'waitlisted', mailed, position: ahead + 1 };
  }

  private async freeSeats(now: Date): Promise<number> {
    const seats = await seatsTaken(
      { tenants: this.tenants, waitlist: this.waitlist, trials: this.trials },
      this.config.trial.inviteMs,
      now,
    );
    const most = (await this.limit?.now()) ?? this.config.maxSlots;
    return most - seats.occupied - seats.offered - seats.invited;
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.answering.then(work, work);
    this.answering = turn.catch(() => undefined);
    return turn;
  }
}
