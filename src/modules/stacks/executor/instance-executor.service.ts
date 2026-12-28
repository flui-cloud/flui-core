import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EntityManager, In } from 'typeorm';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { SILENT_WORKER_MS, waitsForRoom } from '../core/instance-room.core';
import {
  CopyAnswers,
  CopyDestination,
  sharedServices,
} from '../core/copy-remap.core';
import {
  StackInstanceState,
  WANTED_STATES,
  isWanted,
} from '../core/stack-instance-state.core';
import {
  chosenNetwork,
  opensToAnybody,
  realDataNeverCame,
} from '../core/instance-settings.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import {
  StackInstanceEntity,
  StackInstanceOrigin,
} from '../entities/stack-instance.entity';
import {
  HeldInstance,
  StackInstancesRepository,
} from '../repositories/stack-instances.repository';
import { DataHolder, holderOfInstance } from '../data/data-holder';
import { InstanceDataService } from '../data/instance-data.service';
import { InstanceDiskService } from '../services/instance-disk.service';
import { InstanceSpaceService } from '../services/instance-space.service';
import { StackCopyService } from '../services/stack-copy.service';
import { hasSleepWork } from '../sleep/instance-sleep.core';
import { isToldToGo } from '../last-backup/last-backup.core';
import { PreviewLeavingService } from '../last-backup/preview-leaving.service';
import { InstanceSleeperService } from '../sleep/instance-sleeper.service';
import {
  CopyComponentsService,
  CopyProgress,
  CopyWork,
} from './copy-components.service';
import { CopyRows, CopyRowsService } from './copy-rows.service';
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
    private readonly components: CopyComponentsService,
    private readonly data: InstanceDataService,
    private readonly space: InstanceSpaceService,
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
    const rows = await this.recorded(held, instance, snapshot, answers);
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
        (placed ??= this.place(held, instance, snapshot, answers)),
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

  /** What it is made of: recorded in one go the first time, and from then on only read. */
  private async recorded(
    held: HeldInstance,
    instance: StackInstanceEntity,
    snapshot: StackSnapshot,
    answers: CopyAnswers,
  ): Promise<CopyRows> {
    const known = await this.rows.of({ stackInstanceId: held.id });
    if (known.applications.length || (await this.rows.wereSaved(held.id))) {
      assertWhole(snapshot, known);
      return known;
    }
    const destination = await this.destinationOf(instance, snapshot);
    const remap = await this.copies.remap(snapshot, {
      destination,
      versions: instance.versions,
      answers,
    });
    if (instance.realData && remap.carriesSourceKeys) {
      await this.data.assertMayCarry(instance, snapshot, remap);
    }
    const copied = await this.copies.settle(snapshot, remap);
    await this.copies.assertClean(
      snapshot,
      remap,
      copied.components.map((c) => this.copies.manifestsOf(c)),
    );
    await this.rows.save(
      snapshot,
      copied,
      destination,
      {
        stackInstanceId: held.id,
        userId: instance.requestedBy,
        diskMustHold: instance.ceiling?.diskMustHold,
      },
      (manager) => this.claim(manager, held),
    );
    return this.rows.of({ stackInstanceId: held.id });
  }

  /** Whoever still holds it, and only while its generation is the one wanted, may add to it. */
  private async claim(
    manager: EntityManager,
    { id, token, generation }: HeldInstance,
  ): Promise<void> {
    const row = await manager.findOne(StackInstanceEntity, {
      where: { id, lockToken: token, generation, state: In(WANTED_STATES) },
      lock: { mode: 'pessimistic_write' },
    });
    if (!row) throw new OutOfDateError('It is not this worker that makes it.');
  }

  private async place(
    held: HeldInstance,
    instance: StackInstanceEntity,
    snapshot: StackSnapshot,
    answers: CopyAnswers,
  ): Promise<void> {
    const { shared, carriesSourceKeys, refused } = await this.copies.remap(
      snapshot,
      {
        destination: await this.destinationOf(instance, snapshot),
        versions: instance.versions,
        answers,
      },
    );
    const [lost] = refused;
    if (lost) throw new CannotGoOnError(lost.reason, lost.component);
    if (
      carriesSourceKeys &&
      (opensToAnybody(instance) ||
        ['open', 'listed'].includes(chosenNetwork(instance)?.mode))
    ) {
      throw new CannotGoOnError(
        'It is given a key of the original, so it is not made with an open network or open addresses.',
      );
    }
    // What the stack shares is real, and it would be read with data that is too.
    const { realData } = instance;
    const real =
      !!realData &&
      !realDataNeverCame(realData, await this.instances.dataOf(instance.id));
    const { untrusted } = await this.space.prepare(instance.id, {
      shared: real ? [] : sharedServices(snapshot, shared),
      untrusted:
        real ||
        carriesSourceKeys ||
        instance.versions.some((v) => v.from === 'pull_request'),
    });
    const { origin } = instance;
    const found: Pick<StackInstanceOrigin, 'keptClosed' | 'carriesKeys'> = {
      ...(untrusted && !chosenNetwork(instance) ? { keptClosed: true } : {}),
      ...(carriesSourceKeys ? { carriesKeys: true } : {}),
    };
    if (
      Object.keys(found).some((what) => !origin[what as keyof typeof found])
    ) {
      await this.instances.writeOrigin(held, { ...origin, ...found });
    }
  }

  private async destinationOf(
    instance: StackInstanceEntity,
    snapshot: StackSnapshot,
  ): Promise<CopyDestination> {
    return {
      kind: 'instance',
      code: instance.code,
      namespace: instance.namespace,
      clusterId: instance.clusterId,
      projectId: instance.projectId,
      dependencyChoices: instance.dependencyChoices,
      addresses: await this.addresses?.reserve(instance, snapshot),
    };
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
    } catch (second) {
      if (second instanceof OutOfDateError) return again();
      throw second;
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

/** Before anything is stopped, released or thrown away for a copy that can never be whole again. */
function assertWhole(
  { components }: StackSnapshot,
  { applications }: CopyRows,
): void {
  const there = new Set(
    applications
      .filter((a) => a.status !== ApplicationStatus.DELETING)
      .map((a) => a.componentName),
  );
  const gone = components.filter((c) => !there.has(c.name));
  if (!gone.length) return;
  const [were, them] = gone.length > 1 ? ['were', 'them'] : ['was', 'it'];
  throw new CannotGoOnError(
    `${named(gone.map((c) => c.label))} ${were} deleted from this temporary instance. Make a new one to have ${them} back.`,
  );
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
