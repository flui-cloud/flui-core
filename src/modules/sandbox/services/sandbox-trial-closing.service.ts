import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThanOrEqual, Repository } from 'typeorm';
import {
  SandboxTrialEntity,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { SandboxTrialExtensionEntity } from '../entities/sandbox-trial-extension.entity';
import { SANDBOX_CONFIG, SandboxConfig } from '../sandbox.config';
import { DAY_MS, areaDeadline } from '../trial/sandbox-trial.rules';
import { SandboxGuestAccountsService } from './sandbox-guest-accounts.service';
import { SandboxReserveService } from './sandbox-reserve.service';

/** Somebody waiting this long for a space has stopped waiting. */
export const WAITLIST_KEPT_MS = 90 * DAY_MS;

export interface TrialClosingSummary {
  closed: number;
  forgotten: number;
}

/**
 * What happens after the end: once the space is confirmed gone the account goes
 * too, and once its record has been kept long enough so does the record. Neither
 * waits for a mail to be delivered.
 */
@Injectable()
export class SandboxTrialClosingService {
  private readonly logger = new Logger(SandboxTrialClosingService.name);

  constructor(
    @InjectRepository(SandboxTrialEntity)
    private readonly trials: Repository<SandboxTrialEntity>,
    @InjectRepository(SandboxTrialExtensionEntity)
    private readonly changes: Repository<SandboxTrialExtensionEntity>,
    private readonly reserve: SandboxReserveService,
    private readonly accounts: SandboxGuestAccountsService,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
  ) {}

  async runPass(now = new Date()): Promise<TrialClosingSummary> {
    return {
      closed: await this.closeEnded(now),
      forgotten: await this.forget(now),
    };
  }

  private async closeEnded(now: Date): Promise<number> {
    const ended = await this.trials.find({
      where: { state: SandboxTrialState.ENDED, closedAt: IsNull() },
    });
    let closed = 0;
    for (const trial of ended) {
      if (await this.close(trial, now)) closed += 1;
    }
    return closed;
  }

  private async close(trial: SandboxTrialEntity, now: Date): Promise<boolean> {
    const endsAt = trial.endsAt ?? trial.endedAt ?? now;
    const until = areaDeadline(endsAt, this.config.trial.graceMs);
    if (until.getTime() > now.getTime()) return false;
    if (trial.userId) {
      if (await this.reserve.hasUnfinishedFor(trial.userId)) return false;
      if (!(await this.accounts.deleteAfterTrial(trial.userId, now))) {
        return false;
      }
    }
    Object.assign(trial, {
      userId: null,
      closedAt: now,
      stoppedAppIds: [],
      note: null,
      inviteCodeHash: null,
    });
    await this.trials.save(trial);
    await this.changes.update({ trialId: trial.id }, { note: null });
    this.logger.log(`Trial ${trial.id} closed: space and account are gone`);
    return true;
  }

  /** Finished trials, invitations nobody used and requests nobody answered, past their retention. */
  private async forget(now: Date): Promise<number> {
    const { retentionMs, inviteMs } = this.config.trial;
    const before = (ms: number) =>
      LessThanOrEqual(new Date(now.getTime() - ms));
    const old = await this.trials.find({
      where: [
        { state: SandboxTrialState.ENDED, closedAt: before(retentionMs) },
        {
          state: In([SandboxTrialState.INVITED, SandboxTrialState.WAITING]),
          userId: IsNull(),
          invitedAt: before(inviteMs + retentionMs),
        },
        {
          state: SandboxTrialState.WAITLISTED,
          updatedAt: before(WAITLIST_KEPT_MS),
        },
      ],
      select: { id: true },
    });
    for (const { id } of old) {
      await this.changes.delete({ trialId: id });
      await this.trials.delete({ id });
    }
    return old.length;
  }
}
