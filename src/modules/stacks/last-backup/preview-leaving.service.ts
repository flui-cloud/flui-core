/* eslint-disable sonarjs/function-return-type --
   What they return is one union, told apart by whoever reads it. */
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  StackInstanceState,
  isWanted,
} from '../core/stack-instance-state.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackEntity } from '../entities/stack.entity';
import {
  StackPreviewSettings,
  isPreviewKey,
} from '../previews/stack-previews.core';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { isWaking } from '../sleep/instance-sleep.core';
import { InstanceSleepRepository } from '../sleep/instance-sleep.repository';
import { InstanceSleepService } from '../sleep/instance-sleep.service';
import { LAST_BACKUP_NOT_POSSIBLE_CODE, stackConflict } from '../stack-errors';
import {
  LastBackupAsked,
  LeavesAwake,
  isLeftAsleep,
  isToldToGo,
  sleepsPastItsEnd,
} from './last-backup.core';
import {
  LastBackupFor,
  LastBackupPlan,
  LastBackupPlanService,
} from './last-backup-plan.service';

const TRIES = 3;
/** What is being done to it at its end has this long to be over, from when Flui first found it so. */
const WAITED_MS = 2 * 3_600_000;
const UNTIL_CHOSEN = 'It is not removed until somebody chooses.';

type Settings = Pick<StackPreviewSettings, 'lastBackup' | 'by'> | null;

/** What becomes of the data in one that goes. */
export interface Foreseen {
  backedUp: boolean;
  /** Why not. Null when its stack is not set so. */
  because: string | null;
  /** It is not removed until somebody chooses. Null when that is not known. */
  stays: boolean | null;
}

/**
 * The one way Flui removes an instance nobody asks it to: at its own end, or
 * once its pull request is closed. That of a pull request is backed up first
 * when the previews of its stack are set so.
 */
@Injectable()
export class PreviewLeavingService {
  private readonly logger = new Logger(PreviewLeavingService.name);

  constructor(
    @InjectRepository(StackEntity)
    private readonly stacks: Repository<StackEntity>,
    private readonly instances: StackInstancesRepository,
    private readonly plans: LastBackupPlanService,
    private readonly sleep: InstanceSleepService,
    private readonly sleeps: InstanceSleepRepository,
  ) {}

  /** `due` is when it was to go. False while it stays: it was extended, or its last backup needs it awake or at rest. */
  async leave(
    first: StackInstanceEntity,
    due: Date,
    options: { ifExpired?: boolean } = {},
  ): Promise<boolean> {
    const stack = isPreviewKey(first.originKey)
      ? await this.stacks.findOne({ where: { id: first.stackId } })
      : null;
    let instance = first;
    for (let attempt = 0; attempt < TRIES; attempt++) {
      if (!instance || !isWanted(instance.state)) return false;
      const since = sinceWhen(instance, due);
      const whose = whoseBackup(instance, since, stack?.previews);
      if (!whose) return this.instances.requestRemoval(first.id, options);
      if (isWaking(instance) || isLeftUntilChosen(instance, since)) {
        return false;
      }
      const { heldUpSince } = instance.dataWanted ?? {};
      const isHeldUp = Date.parse(heldUpSince ?? '') >= since.getTime();
      const isLate =
        isHeldUp && Date.now() - Date.parse(heldUpSince) >= WAITED_MS;
      const plan = await this.plans.plan(instance, whose);
      const asked = askedOf(plan, whose, isLate);
      if (asked === 'asleep') return this.wake(instance, whose);
      if (!asked) {
        if (!isHeldUp) await this.instances.heldUp(instance, new Date());
        return false;
      }
      const how = isToldToGo(instance) ? {} : options;
      if (await this.instances.requestRemovalWith(instance, asked, how)) {
        return true;
      }
      instance = await this.instances.findById(instance.id);
      if (how.ifExpired && instance?.expiresAt > new Date()) return false;
    }
    return false;
  }

  /** What `leave` would make of one whose time is up, were these the settings. Null when it stays until somebody chooses. */
  async foresee(
    id: string,
    due: Date,
    previews: Settings,
  ): Promise<Foreseen | null> {
    const instance = await this.instances.findById(id);
    if (!instance || !isWanted(instance.state)) return null;
    const since = sinceWhen(instance, due);
    const whose = whoseBackup(instance, since, previews);
    if (!whose) return { backedUp: false, because: null, stays: false };
    if (isLeftUntilChosen(instance, since)) return null;
    const plan = await this.plans.plan(instance, whose);
    const asked = askedOf(plan, whose, false);
    const kept = { backedUp: true, because: null, stays: false };
    if (!asked || asked === 'asleep') return kept;
    if ('without' in asked) {
      return { backedUp: false, because: asked.without, stays: false };
    }
    return asked.cannot
      ? {
          backedUp: false,
          because: `${asked.cannot} ${UNTIL_CHOSEN}`,
          stays: true,
        }
      : kept;
  }

  /** For a person who asks for it by name, on one that could not be woken. */
  async wakeAgain(id: string): Promise<void> {
    const instance = await this.instances.findById(id);
    if (!instance || !sleepsPastItsEnd(instance)) return;
    const { leaves } = instance.dataWanted ?? {};
    if (!leaves) return;
    await this.wake(instance, leaves);
    const now = await this.instances.findById(id);
    const reason = now?.asleep?.forLastBackup?.reason;
    if (reason) throw stackConflict(LAST_BACKUP_NOT_POSSIBLE_CODE, reason);
  }

  /** Once for each end it has, and only with room for it. Written down first, so that a second time is known for one. */
  private async wake(
    instance: StackInstanceEntity,
    { by, keyId }: Pick<LastBackupFor, 'by' | 'keyId'>,
  ): Promise<false> {
    const woken = { at: new Date().toISOString() };
    const automatic: LeavesAwake = { ...woken, by, auto: true };
    if (keyId) automatic.keyId = keyId;
    const told = isToldToGo(instance) ? instance.dataWanted.leaves : null;
    const leaves = told ?? automatic;
    if (!(await this.sleeps.markForBackup(instance, woken, leaves))) {
      return false;
    }
    try {
      await this.sleep.wakeUp(instance, { pastItsEnd: true });
      this.logger.log(`Instance ${instance.id} wakes up for its last backup`);
    } catch (error) {
      if (!(error instanceof HttpException)) throw error;
      const failed = { ...woken, reason: error.message };
      // Whoever asked is told that it stays, so nothing removes it later in their name alone.
      await this.sleeps.markForBackup(instance, failed, automatic);
    }
    return false;
  }
}

const sinceWhen = (instance: StackInstanceEntity, due: Date): Date =>
  isToldToGo(instance) ? new Date(instance.dataWanted.leaves.at) : due;

const isLeftUntilChosen = (
  { state, asleep }: StackInstanceEntity,
  since: Date,
): boolean =>
  state === StackInstanceState.ASLEEP && isLeftAsleep(asleep, since);

/**
 * In whose name its last backup is made; null when it goes without. What was
 * begun for it goes on when the settings are turned off: only a person who
 * chooses for that instance takes it back.
 */
function whoseBackup(
  instance: StackInstanceEntity,
  since: Date,
  previews: Settings | undefined,
): LastBackupFor | null {
  const leaves = instance.dataWanted?.leaves;
  if (isToldToGo(instance)) {
    return { ...inNameOf(leaves), asked: true };
  }
  if (!isPreviewKey(instance.originKey)) return null;
  if (previews?.lastBackup) return { by: previews.by ?? '' };
  const isBegun =
    !!instance.asleep?.forLastBackup ||
    (!!leaves && Date.parse(leaves.at) >= since.getTime());
  if (!isBegun) return null;
  return leaves ? inNameOf(leaves) : { by: previews?.by ?? '' };
}

/** A key may do less than whoever it is of. */
const inNameOf = ({ by, keyId }: LeavesAwake): LastBackupFor => ({
  by,
  ...(keyId ? { keyId } : {}),
});

/** What to ask for with its removal; null while something is being done to it. */
function askedOf(
  { of, stack, whyNot }: LastBackupPlan,
  { by, keyId, asked: byName }: LastBackupFor,
  isLate: boolean,
): LastBackupAsked | 'asleep' | null {
  const at = new Date().toISOString();
  const wanted = {
    at,
    by,
    ...(keyId ? { keyId } : {}),
    ...(byName ? {} : { auto: true as const }),
    stack,
  };
  if (!whyNot) return { ...wanted, of };
  const { kind, reason } = whyNot;
  if (kind === 'asleep') return 'asleep';
  if (kind === 'busy' && !isLate) return null;
  // Whoever asked for one by name is not left without it unasked.
  return kind === 'unwanted' && !byName
    ? { at, without: reason }
    : { ...wanted, of: [], cannot: reason };
}
