import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { SILENT_WORKER_MS, waitsForRoom } from '../core/instance-room.core';
import { CopyAnswers } from '../core/copy-remap.core';
import {
  StackInstanceState,
  isWanted,
} from '../core/stack-instance-state.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import {
  HeldInstance,
  StackInstancesRepository,
} from '../repositories/stack-instances.repository';
import { DataHolder, holderOfInstance } from '../data/data-holder';
import { InstanceDataService } from '../data/instance-data.service';
import { InstanceDiskService } from '../services/instance-disk.service';
import { StackCopyService } from '../services/stack-copy.service';
import { hasSleepWork } from '../sleep/instance-sleep.core';
import { isToldToGo } from '../last-backup/last-backup.core';
import { PreviewLeavingService } from '../last-backup/preview-leaving.service';
import { InstanceSleeperService } from '../sleep/instance-sleeper.service';
import { InstanceMakingService } from './instance-making.service';
import {
  CopyComponentsService,
  CopyProgress,
  CopyWork,
} from './copy-components.service';
import { CopyRowsService } from './copy-rows.service';
import {
  CannotGoOnError,
  OutOfDateError,
  TroubleError,
  UncertainDataError,
  ofComponent,
} from './executor-errors';
import { Attempt, InstanceAttemptsService } from './instance-attempts.service';
import {
  INSTANCE_ADDRESSES_PORT,
  INSTANCE_REMOVAL_PORT,
  InstanceAddressesPort,
  InstanceRemovalPort,
} from './instance-ports';
import {
  AFTER_TROUBLE_MS,
  HOLD_MS,
  NEXT_LOOK_MS,
  PassOutcome,
  gaveUp,
  inFull,
  isOver,
  named,
  renewLock,
} from './pass';

/** Most of a removal is over by then; what is not is looked at by the periodic round. */
const REMOVAL_FOLLOWED_MS = 10 * 60_000;

/**
 * Brings a temporary instance to what is wanted of it, for its creation, each
 * update and its removal alike. One call is one short pass: it reads what is
 * recorded, does what can be done now and returns, so a pass that was cut
 * short anywhere is simply followed by another one.
 */
@Injectable()
export class InstanceExecutorService {
  private readonly logger = new Logger(InstanceExecutorService.name);

  constructor(
    private readonly instances: StackInstancesRepository,
    private readonly attempts: InstanceAttemptsService,
    private readonly copies: StackCopyService,
    private readonly rows: CopyRowsService,
    private readonly making: InstanceMakingService,
    private readonly components: CopyComponentsService,
    private readonly data: InstanceDataService,
    private readonly disk: InstanceDiskService,
    private readonly encryption: EncryptionService,
    private readonly sleeper: InstanceSleeperService,
    private readonly leaving: PreviewLeavingService,
    @Optional()
    @Inject(INSTANCE_REMOVAL_PORT)
    private readonly removal?: InstanceRemovalPort,
    @Optional()
    @Inject(INSTANCE_ADDRESSES_PORT)
    private readonly addresses?: InstanceAddressesPort,
  ) {}

  async advance(id: string): Promise<PassOutcome> {
    let instance = await this.instances.findById(id);
    if (!instance) return done(StackInstanceState.REMOVED);
    const goes = instance.expiresAt <= new Date() || isToldToGo(instance);
    if (isWanted(instance.state) && goes) {
      await this.leaving.leave(instance, instance.expiresAt, {
        ifExpired: true,
      });
      instance = await this.instances.findById(id);
    }
    if (!isWanted(instance.state)) return this.remove(instance);
    const sleeps = hasSleepWork(instance);
    if (!isBeingMade(instance.state) && !sleeps) {
      await this.attempts.settle(instance);
      return done(instance.state);
    }

    const silentSince = instance.lockExpiresAt;
    const held = await this.instances.hold(id, HOLD_MS);
    // Whoever has it goes on, and looks again if what is wanted changed meanwhile.
    if (!held) return done(instance.state);
    const lock = renewLock(() => this.instances.keep(held, HOLD_MS));
    try {
      return sleeps
        ? await this.sleeper.advance(held)
        : await this.pass(held, silentSince, lock.lost);
    } finally {
      lock.end();
      await this.instances
        .release(held)
        .catch((error: Error) =>
          this.logger.warn(`Instance ${id} not let go: ${error.message}`),
        );
    }
  }

  private async remove(instance: StackInstanceEntity): Promise<PassOutcome> {
    const { id, cleaningSince, state } = instance;
    await this.attempts.closeAll(id);
    if (state === StackInstanceState.REMOVED || !this.removal) {
      return done(state);
    }
    const left = await this.removal.advance(id);
    const followed =
      left.state === StackInstanceState.REMOVING &&
      Date.now() - (cleaningSince?.getTime() ?? 0) < REMOVAL_FOLLOWED_MS;
    return {
      state: left.state,
      againInMs: left.again && followed ? NEXT_LOOK_MS : null,
    };
  }

  private async pass(
    held: HeldInstance,
    silentSince: Date | null,
    stop: AbortSignal,
  ): Promise<PassOutcome> {
    let attempt: Attempt | null = null;
    try {
      const instance = await this.current(held);
      attempt = await this.attempts.open(instance, held.generation);
      if (instance.state === StackInstanceState.REQUESTED) {
        await this.move(held, StackInstanceState.PREPARING);
        instance.state = StackInstanceState.PREPARING;
      }
      const left = await this.data.clear(this.holder(held), instance, () =>
        this.assertCurrent(held),
      );
      if (left) {
        return await this.wait(held, attempt, { total: 1, waitingFor: [left] });
      }
      if (
        silentSince &&
        Date.now() - silentSince.getTime() > SILENT_WORKER_MS
      ) {
        throw new CannotGoOnError(
          'Nothing worked on it for so long that the room kept for it may have been given to others. Try again to have it checked.',
        );
      }
      const sealed = await this.instances.sealedOf(held.id);
      if (!sealed.snapshotSealed) {
        throw new CannotGoOnError(
          'What it is a copy of was not recorded. Remove it and make another one.',
        );
      }
      const snapshot = this.copies.unseal(sealed.snapshotSealed);
      const answers: CopyAnswers = sealed.answersSealed
        ? JSON.parse(this.encryption.decrypt(sealed.answersSealed))
        : {};
      return await this.make(held, instance, snapshot, answers, attempt, stop);
    } catch (error) {
      return this.failed(held, attempt, ofComponent(error));
    }
  }

  private async make(
    held: HeldInstance,
    instance: StackInstanceEntity,
    snapshot: StackSnapshot,
    answers: CopyAnswers,
    attempt: Attempt,
    stop: AbortSignal,
  ): Promise<PassOutcome> {
    const rows = await this.making.recorded(held, instance, snapshot, answers);
    let placed: Promise<void> | null = null;
    const work: CopyWork = {
      kind: 'instance',
      snapshot,
      versions: instance.versions,
      rows,
      addresses: await this.addresses?.reserve(instance, snapshot),
      since: attempt.createdAt,
      dataCheckedAt: instance.dataCheckedAt,
      outOfTime: isOver(attempt.metadata.troubleSince),
      stop,
      requestedBy: instance.requestedBy,
      closeAddresses: () => this.addresses?.close(instance),
      beforeRelease: () =>
        (placed ??= this.making.place(held, instance, snapshot, answers)),
      assertCurrent: () => this.assertCurrent(held),
    };
    // Whatever it throws ends the pass here, before anything has an address.
    const { awaited: first, data } = await this.data.prepare(
      this.holder(held),
      instance,
      work,
    );
    if (first) {
      const total = snapshot.components.length;
      return this.wait(held, attempt, { total, waitingFor: [first] });
    }
    const progress = await this.components.advance(work);
    if (progress.waitingFor.length) {
      if (progress.unwell.length && !progress.moving) {
        throw new TroubleError(
          `${named(progress.unwell)} started and is not running any more.`,
        );
      }
      return this.wait(held, attempt, progress);
    }
    if (data.heldBack()) {
      return this.wait(held, attempt, {
        ...progress,
        waitingFor: ['the copied data to be ready'],
      });
    }
    const old = await data.over();
    if (old) {
      return this.wait(held, attempt, { ...progress, waitingFor: [old] });
    }
    const limit = await this.disk.hold(instance);
    if (limit)
      throw new TroubleError(`Its disk limit is not in force: ${limit}.`);
    await this.data.ready(this.holder(held));
    const { applications } = await this.rows.of({ stackInstanceId: held.id });
    const awaited = await this.addresses?.publish(instance, applications);
    if (awaited || waitsForRoom(instance, applications)) {
      return this.wait(held, attempt, {
        ...progress,
        waitingFor: [awaited ?? 'room on the cluster'],
      });
    }
    await this.move(held, StackInstanceState.READY);
    await this.attempts.close(attempt);
    return done(StackInstanceState.READY);
  }

  private async wait(
    held: HeldInstance,
    attempt: Attempt,
    {
      total,
      running,
      waitingFor,
    }: Pick<CopyProgress, 'total' | 'waitingFor'> & { running?: number },
  ): Promise<PassOutcome> {
    await this.assertCurrent(held);
    // The last tenth is what comes after everything runs.
    const progress =
      running === undefined
        ? attempt.progress
        : Math.floor((running / Math.max(total, 1)) * 90);
    await this.attempts.say(attempt, progress, {
      waitingFor,
      trouble: null,
      troubleSince: null,
    });
    return {
      state: StackInstanceState.PREPARING,
      againInMs: NEXT_LOOK_MS,
    };
  }

  private async failed(
    held: HeldInstance,
    attempt: Attempt | null,
    error: Error,
  ): Promise<PassOutcome> {
    const { message } = error;
    try {
      if (error instanceof OutOfDateError) return again();
      if (error instanceof UncertainDataError) {
        const { what } = error;
        return await this.stop(held, attempt, 'needs_check', message, what);
      }
      if (error instanceof CannotGoOnError) {
        return await this.stop(held, attempt, 'failed', message);
      }
      // What was cut short because something else is wanted is no trouble.
      await this.assertCurrent(held);
      this.logger.warn(
        `Instance ${held.id} has to be retried: ${inFull(error)}`,
      );
      const since = attempt && (await this.attempts.trouble(attempt, message));
      if (isOver(since)) {
        return await this.stop(held, attempt, 'failed', gaveUp(error));
      }
      return {
        state: StackInstanceState.PREPARING,
        againInMs: AFTER_TROUBLE_MS,
      };
    } catch (error_) {
      if (error_ instanceof OutOfDateError) return again();
      throw error_;
    }
  }

  /** Data of the original that is not ready is not left behind: it goes first, and then this ends. */
  private async stop(
    held: HeldInstance,
    attempt: Attempt | null,
    how: 'failed' | 'needs_check',
    message: string,
    what = message,
  ): Promise<PassOutcome> {
    const last = await this.data.giveUp(this.holder(held), message, what);
    if (last !== null) return this.end(held, attempt, how, last);
    if (attempt) {
      await this.attempts.say(attempt, attempt.progress, {
        waitingFor: ['what was copied to be removed'],
        trouble: null,
        troubleSince: null,
      });
    }
    return again();
  }

  private async end(
    held: HeldInstance,
    attempt: Attempt | null,
    how: 'failed' | 'needs_check',
    message: string,
  ): Promise<PassOutcome> {
    const state =
      how === 'failed'
        ? StackInstanceState.FAILED
        : StackInstanceState.NEEDS_CHECK;
    // The state first: an attempt left open is closed later, a state left behind is nobody's.
    await this.move(held, state, message);
    if (attempt) await this.attempts.close(attempt, message);
    return done(state);
  }

  private async move(
    held: HeldInstance,
    to: StackInstanceState,
    lastError?: string,
  ): Promise<void> {
    if (!(await this.instances.move(held, to, { lastError }))) {
      throw new OutOfDateError(`It could not become ${to}.`);
    }
  }

  private holder(held: HeldInstance): DataHolder {
    return holderOfInstance(this.instances, held, (sealed) =>
      this.encryption.decrypt(sealed),
    );
  }

  private async current(held: HeldInstance): Promise<StackInstanceEntity> {
    const instance = await this.instances.findById(held.id);
    if (
      !instance ||
      !isBeingMade(instance.state) ||
      instance.generation !== held.generation
    ) {
      throw new OutOfDateError('Something else is wanted of it now.');
    }
    return instance;
  }

  private async assertCurrent(held: HeldInstance): Promise<void> {
    if (await this.instances.keep(held, HOLD_MS)) return;
    throw new OutOfDateError('Something else is wanted of it now.');
  }
}

const isBeingMade = (state: StackInstanceState): boolean =>
  state === StackInstanceState.REQUESTED ||
  state === StackInstanceState.PREPARING;

const done = (state: StackInstanceState): PassOutcome => ({
  state,
  againInMs: null,
});

const again = (): PassOutcome => ({
  state: StackInstanceState.PREPARING,
  againInMs: 0,
});
