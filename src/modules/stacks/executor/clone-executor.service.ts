import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RegistryImageCopyService } from '../../flui-registry/services/registry-image-copy.service';
import { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { mayHoldUnready } from '../core/real-data-held.core';
import { isWorkedOn } from '../core/stack-cloning.core';
import { ownImage } from '../core/copy-settle.core';
import { chooseVersions } from '../core/copy-versions.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import { CloneFenceService } from '../data/clone-fence.service';
import { DataHolder, DataPlace, holderOfClone } from '../data/data-holder';
import { InstanceDataService } from '../data/instance-data.service';
import { isStore } from '../data/step-scripts.core';
import {
  CloningStack,
  HeldCloning,
  StackCloningRepository,
} from '../repositories/stack-cloning.repository';
import { StackCopyService } from '../services/stack-copy.service';
import { CloneMembersRemoval } from './clone-members.removal';
import { CopyComponentsService, CopyWork } from './copy-components.service';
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
  AFTER_TROUBLE_MS,
  HOLD_MS,
  NEXT_LOOK_MS,
  gaveUp,
  inFull,
  isOver,
  named,
  renewLock,
} from './pass';

/** When to look again; null leaves it to whoever asks next, or to the periodic round. */
type Again = number | null;

/**
 * Starts what a permanent copy is made of, or takes it back once it was given
 * up. As for a temporary instance, one call is one short pass over what is
 * recorded, so a pass cut short anywhere is followed by another one. The
 * applications are the project's own from the first moment; only the release
 * of each is left to do here.
 */
@Injectable()
export class CloneExecutorService {
  private readonly logger = new Logger(CloneExecutorService.name);

  constructor(
    private readonly clones: StackCloningRepository,
    private readonly attempts: InstanceAttemptsService,
    private readonly copies: StackCopyService,
    private readonly rows: CopyRowsService,
    private readonly components: CopyComponentsService,
    private readonly removal: CloneMembersRemoval,
    private readonly images: RegistryImageCopyService,
    private readonly data: InstanceDataService,
    private readonly fence: CloneFenceService,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
  ) {}

  async advance(id: string): Promise<Again> {
    const held = await this.clones.hold(id, HOLD_MS);
    if (!held) return null;
    const lock = renewLock(() => this.clones.keep(held, HOLD_MS));
    try {
      return await this.pass(held, lock.lost);
    } finally {
      lock.end();
      await this.clones
        .release(held)
        .catch((error: Error) =>
          this.logger.warn(`Copy ${id} not let go: ${error.message}`),
        );
    }
  }

  private async pass(held: HeldCloning, stop: AbortSignal): Promise<Again> {
    const stack = await this.clones.find(held.id);
    if (!stack || !isWorkedOn(stack.cloning)) return null;
    if (stack.cloning.state === 'leaving') return this.takeBack(held, stack);
    let attempt: Attempt | null = null;
    try {
      attempt = (await this.operations.findOne({
        where: { id: stack.cloning.operationId },
      })) as Attempt | null;
      if (!attempt) {
        throw new CannotGoOnError('Its progress was lost. Try again.');
      }
      const place = placeOf(stack);
      const left =
        place &&
        (await this.data.clear(this.holder(held, stack), place, () =>
          this.assertCurrent(held),
        ));
      if (left) {
        await this.attempts.say(attempt, attempt.progress, waits([left]));
        return NEXT_LOOK_MS;
      }
      return await this.make(held, stack, attempt, stop);
    } catch (error) {
      return this.failed(held, stack, attempt, ofComponent(error));
    }
  }

  private async make(
    held: HeldCloning,
    stack: CloningStack,
    attempt: Attempt,
    stop: AbortSignal,
  ): Promise<Again> {
    const { id, cloning } = stack;
    const snapshot = this.copies.unseal(cloning.snapshot);
    const { versions, requestedBy, dataCheckedAt } = cloning;
    const rows = recorded(await this.rows.of({ stackId: id }), cloning);
    let placed: Promise<void> | null = null;
    const work: CopyWork = {
      kind: 'clone',
      snapshot,
      versions,
      rows,
      since: attempt.createdAt,
      dataCheckedAt: dataCheckedAt ? new Date(dataCheckedAt) : null,
      outOfTime: isOver(attempt.metadata.troubleSince),
      stop,
      requestedBy,
      beforeRelease: () =>
        (placed ??= this.bringImages(held, snapshot, versions, rows, stop)),
      assertCurrent: () => this.assertCurrent(held),
    };
    const awaited = cloning.realData && (await this.dataOf(held, stack, work));
    if (awaited) {
      await this.assertCurrent(held);
      await this.attempts.say(attempt, attempt.progress, waits([awaited]));
      return NEXT_LOOK_MS;
    }
    const progress = await this.components.advance(work);
    const { total, running, moving, waitingFor, unwell } = progress;
    await this.assertCurrent(held);
    if (waitingFor.length) {
      if (unwell.length && !moving) {
        throw new TroubleError(
          `${named(unwell)} started and is not running any more.`,
        );
      }
      await this.attempts.say(
        attempt,
        Math.floor((running / Math.max(total, 1)) * 90),
        waits(waitingFor),
      );
      return NEXT_LOOK_MS;
    }
    if (work.data?.heldBack()) {
      await this.attempts.say(
        attempt,
        attempt.progress,
        waits(['the copied data to be ready']),
      );
      return NEXT_LOOK_MS;
    }
    const old = await work.data?.over();
    if (old) {
      await this.attempts.say(attempt, attempt.progress, waits([old]));
      return NEXT_LOOK_MS;
    }
    // As when it stops: an operation left open is closed later, a state left behind is nobody's.
    if (!(await this.clones.finish(held))) throw outOfDate();
    await this.attempts.close(attempt);
    return null;
  }

  /**
   * Copies the data of the original and prepares it, with nothing but
   * databases running and the copy closed to the rest of its project. What is
   * still being done, or null when the components may be looked at.
   */
  private async dataOf(
    held: HeldCloning,
    stack: CloningStack,
    work: CopyWork,
  ): Promise<string | null> {
    const place = placeOf(stack);
    if (!place) {
      throw new CannotGoOnError(
        'Its applications are not there any more. Give the copy up, and make another one.',
      );
    }
    const where = { id: held.id, ...place };
    const { beforeRelease } = work;
    let isRight: Promise<void> | null = null;
    work.beforeRelease = async () => {
      isRight ??= this.fence.close(where, {
        all: stack.cloning.applicationIds,
        stores: work.rows.applications.filter(isStore).map((a) => a.id),
      });
      await isRight;
      await beforeRelease();
    };
    const { awaited, data } = await this.data.prepare(
      this.holder(held, stack),
      place,
      work,
    );
    // It may have become ready just now, and what is released next is let out.
    if (!awaited && !data.heldBack()) {
      isRight = this.fence.open(where);
      await isRight;
    }
    return awaited;
  }

  private holder(held: HeldCloning, stack: CloningStack): DataHolder {
    return holderOfClone(this.clones, held, stack);
  }

  /** All of them before the first one starts: from then on the original may go away. */
  private async bringImages(
    held: HeldCloning,
    snapshot: StackSnapshot,
    versions: CloningStack['cloning']['versions'],
    { applications }: CopyRows,
    stop: AbortSignal,
  ): Promise<void> {
    const chosen = chooseVersions(snapshot, versions).versions;
    for (const source of snapshot.components) {
      const app = applications.find((a) => a.componentName === source.label);
      const version = chosen.find(
        (v) => v.applicationId === source.applicationId,
      );
      const own = app && version && ownImage({ source, version }, app.id);
      if (!own) continue;
      await this.assertCurrent(held);
      try {
        await this.images.copy(own.copy, stop);
      } catch (error) {
        throw ofComponent(error, source.label);
      }
    }
  }

  private async takeBack(
    held: HeldCloning,
    stack: CloningStack,
  ): Promise<Again> {
    const place = placeOf(stack);
    if (place) {
      try {
        const holder = this.holder(held, stack);
        if (!(await this.data.stopJobs(holder, place))) return NEXT_LOOK_MS;
      } catch (error) {
        this.logger.warn(`Copy ${held.id} not removed yet: ${inFull(error)}`);
        await this.clones.note(held, {
          error:
            'The copy of the data could not be stopped, because the cluster does not answer. The removal goes on once it does.',
        });
        return null;
      }
    }
    const { left, trouble } = await this.removal.clear(stack);
    if (!left.length) {
      if (place) await this.fence.open({ id: held.id, ...place });
      await this.clones.dissolve(held);
      return null;
    }
    await this.clones.note(held, { error: trouble });
    return trouble ? null : NEXT_LOOK_MS;
  }

  private async failed(
    held: HeldCloning,
    stack: CloningStack,
    attempt: Attempt | null,
    error: Error,
  ): Promise<Again> {
    const { message } = error;
    try {
      if (error instanceof OutOfDateError) return NEXT_LOOK_MS;
      if (error instanceof UncertainDataError) {
        const { what } = error;
        return await this.stop(
          held,
          stack,
          attempt,
          'needs_check',
          message,
          what,
        );
      }
      if (error instanceof CannotGoOnError) {
        return await this.stop(held, stack, attempt, 'failed', message);
      }
      // What was cut short because something else is wanted is no trouble.
      await this.assertCurrent(held);
      this.logger.warn(`Copy ${held.id} has to be retried: ${inFull(error)}`);
      const since = attempt && (await this.attempts.trouble(attempt, message));
      if (isOver(since)) {
        return await this.stop(held, stack, attempt, 'failed', gaveUp(error));
      }
      return AFTER_TROUBLE_MS;
    } catch (error_) {
      if (error_ instanceof OutOfDateError) return NEXT_LOOK_MS;
      throw error_;
    }
  }

  /** Data of the original that is not ready is not left behind: it goes first, and then this ends. */
  private async stop(
    held: HeldCloning,
    stack: CloningStack,
    attempt: Attempt | null,
    state: 'failed' | 'needs_check',
    message: string,
    what = message,
  ): Promise<Again> {
    const holder = this.holder(held, stack);
    const last = await this.data.giveUp(holder, message, what);
    if (last === null) {
      if (attempt) {
        const left = ['what was copied to be removed'];
        await this.attempts.say(attempt, attempt.progress, waits(left));
      }
      return 0;
    }
    const place = placeOf(stack);
    if (place && !mayHoldUnready(await holder.dataOf())) {
      await this.fence
        .open({ id: held.id, ...place })
        .catch((error: Error) =>
          this.logger.warn(`Copy ${held.id} left closed: ${error.message}`),
        );
    }
    if (!(await this.clones.note(held, { state, error: last }))) {
      throw outOfDate();
    }
    if (attempt) await this.attempts.close(attempt, last);
    return null;
  }

  private async assertCurrent(held: HeldCloning): Promise<void> {
    if (!(await this.clones.keep(held, HOLD_MS))) throw outOfDate();
  }
}

/** Only what the copy made: its space is one others use too. */
function recorded(
  { applications, installs }: CopyRows,
  { applicationIds, installIds }: CloningStack['cloning'],
): CopyRows {
  return {
    applications: applications.filter((a) => applicationIds.includes(a.id)),
    installs: installs.filter((i) => installIds.includes(i.id)),
  };
}

const waits = (waitingFor: string[]) => ({
  waitingFor,
  trouble: null,
  troubleSince: null,
});

/** Null for a copy without data of its original. */
const placeOf = ({
  clusterId,
  projectId,
  cloning,
}: CloningStack): DataPlace | null => {
  const { realData, dataWanted, dependencyChoices, namespace, code } = cloning;
  return realData
    ? {
        namespace,
        code,
        clusterId,
        projectId,
        realData,
        dataWanted: dataWanted ?? null,
        dependencyChoices,
        permanent: true,
      }
    : null;
};

const outOfDate = () =>
  new OutOfDateError('Something else is wanted of it now.');
