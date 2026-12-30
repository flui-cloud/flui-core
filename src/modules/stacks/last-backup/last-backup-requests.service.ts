import { Injectable } from '@nestjs/common';
import {
  StackInstanceState,
  isWanted,
} from '../core/stack-instance-state.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { isWaking } from '../sleep/instance-sleep.core';
import {
  LAST_BACKUP_NOT_POSSIBLE_CODE,
  STACK_INSTANCE_BUSY_CODE,
  instanceNotFound,
  stackConflict,
} from '../stack-errors';
import {
  isLastBackupDue,
  isToldToGo,
  whyLastBackupWaits,
} from './last-backup.core';
import {
  LastBackupFor,
  LastBackupPlanService,
} from './last-backup-plan.service';

const TRIES = 3;

/** The removal of an instance by somebody who says whether a last backup is made of it. */
@Injectable()
export class LastBackupRequestsService {
  constructor(
    private readonly instances: StackInstancesRepository,
    private readonly plans: LastBackupPlanService,
  ) {}

  /**
   * Asked twice it is one backup. On one whose backup could not be made, it is
   * tried again. One that sleeps past its end, or wakes for it, is only told so
   * here: it goes once it is awake, and waking it is not done here.
   */
  async removeWith(
    first: StackInstanceEntity,
    whose: LastBackupFor,
  ): Promise<void> {
    await this.untilAsked(first, async (instance) => {
      const isGoing = !isWanted(instance.state);
      if (isGoing) {
        const data = await this.instances.dataOf(instance.id);
        const isUnderWay =
          isLastBackupDue(instance, data) &&
          !whyLastBackupWaits(instance, data);
        if (isUnderWay || instance.state === StackInstanceState.REMOVED) {
          return true;
        }
      }
      if (isWaking(instance) && isToldToGo(instance)) return true;
      const { of, stack, whyNot } = await this.plans.plan(instance, whose);
      const by = {
        at: new Date().toISOString(),
        by: whose.by,
        ...(whose.keyId ? { keyId: whose.keyId } : {}),
      };
      if (whyNot?.kind === 'asleep' && instance.asleep?.forLastBackup) {
        return this.instances.tellToGo(instance, by);
      }
      if (whyNot) {
        throw stackConflict(LAST_BACKUP_NOT_POSSIBLE_CODE, whyNot.reason);
      }
      const asked = { ...by, stack, of };
      return isGoing
        ? this.instances.askLastBackupAgain(instance, asked)
        : this.instances.requestRemovalWith(instance, asked);
    });
  }

  /** Also one that waits for its last backup, which then goes without. */
  async removeWithout(first: StackInstanceEntity): Promise<void> {
    await this.untilAsked(first, async (instance) => {
      if (isWanted(instance.state)) {
        return this.instances.requestRemoval(instance.id);
      }
      const data = await this.instances.dataOf(instance.id);
      if (!isLastBackupDue(instance, data)) return true;
      return this.instances.askLastBackupAgain(instance, {
        at: new Date().toISOString(),
        without: null,
      });
    });
  }

  private async untilAsked(
    first: StackInstanceEntity,
    ask: (instance: StackInstanceEntity) => Promise<boolean>,
  ): Promise<void> {
    let instance = first;
    for (let attempt = 0; attempt < TRIES; attempt++) {
      if (await ask(instance)) return;
      instance = await this.instances.findById(instance.id);
      if (!instance) throw instanceNotFound();
    }
    throw stackConflict(
      STACK_INSTANCE_BUSY_CODE,
      'This temporary instance is changing right now. Try again.',
    );
  }
}
