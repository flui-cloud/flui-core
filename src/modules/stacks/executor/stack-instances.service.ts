import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  ApplicationAccessService,
  InstanceAct,
} from '../../applications/services/application-access.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { chooseVersions } from '../core/copy-versions.core';
import { holdsOrAwaitsPeople } from '../core/real-data-held.core';
import {
  StackInstanceState,
  isWanted,
} from '../core/stack-instance-state.core';
import {
  NOT_WHOLE_SAVED,
  isHalfGone,
  isUnused,
  mayRepeat,
  savedIn,
} from '../data/instance-data.core';
import { StepPlansService } from '../data/step-plans.service';
import type { ForeseenRealData } from '../data/real/real-data.core';
import {
  RealDataAsk,
  RealDataCheckService,
} from '../data/real/real-data-check.service';
import {
  StackInstanceEntity,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import {
  InstanceWorkRepository,
  WantedWork,
} from '../repositories/instance-work.repository';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { StackCopyReader } from '../services/stack-copy-reader.service';
import { StackCopyService } from '../services/stack-copy.service';
import { StackInstanceAdmissionService } from '../services/stack-instance-admission.service';
import {
  KEY_KEPT_FROM_ORIGINAL,
  STACK_INSTANCE_BUSY_CODE,
  STACK_INSTANCE_CANNOT_SAVE_CODE,
  STACK_INSTANCE_DATA_UNCERTAIN_CODE,
  STACK_INSTANCE_NOTHING_SAVED_CODE,
  STACK_INSTANCE_REAL_DATA_CODE,
  STACK_INSTANCE_REAL_DATA_REMOVED_CODE,
  instanceLeaving,
  instanceNotFound,
  stackConflict,
  stackCopyRefused,
} from '../stack-errors';
import { isToldToGo } from '../last-backup/last-backup.core';
import { lastBackupFor } from '../last-backup/last-backup-plan.service';
import { LastBackupRequestsService } from '../last-backup/last-backup-requests.service';
import {
  asAsked,
  assertAwake,
  assertSamePullRequest,
  dataUncertain,
  isStopped,
  pinned,
} from './instance-asked.core';
import { InstanceTargetsService } from './instance-targets.service';
import {
  type CreateInstance,
  type CreatedInstance,
  InstanceCreationService,
} from './instance-creation.service';
import {
  type InstanceView,
  InstanceViewsService,
} from './instance-views.service';
import { InstanceQueue } from './instance-queue.service';

export { isStopped } from './instance-asked.core';
export { REHEARSED_CODE } from './instance-creation.service';
export type { CreateInstance } from './instance-creation.service';
export type { InstanceView } from './instance-views.service';

const TRIES = 3;

/**
 * What can be asked about temporary instances, by whoever asks: a person, an
 * agent, a CI job. It answers at once; the executor does the rest.
 */
@Injectable()
export class StackInstancesService {
  private readonly logger = new Logger(StackInstancesService.name);

  constructor(
    private readonly instances: StackInstancesRepository,
    private readonly work: InstanceWorkRepository,
    private readonly admission: StackInstanceAdmissionService,
    private readonly copies: StackCopyService,
    private readonly reader: StackCopyReader,
    private readonly access: ApplicationAccessService,
    private readonly queue: InstanceQueue,
    private readonly realData: RealDataCheckService,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly lastBackups: LastBackupRequestsService,
    private readonly creation: InstanceCreationService,
    private readonly views: InstanceViewsService,
    private readonly targets: InstanceTargetsService,
    private readonly plans: StepPlansService,
  ) {}

  /** What cannot be copied is refused here, before anything is recorded. */
  async create(
    user: AuthenticatedUser,
    input: CreateInstance,
  ): Promise<CreatedInstance> {
    const made = await this.creation.create(user, input);
    await this.wake(made.instance);
    return made;
  }

  /**
   * Other versions for the components named; the others keep the one they have.
   * `dataChecked` as in `retry`: a new version alone does not make the data good.
   * `checkedAt` is the generation somebody said it of, and counts for no other.
   * `saveData` keeps a copy of all its data first, for `restoreSavedData`.
   * `startsOver` gives one that stopped before it was ever ready new data for
   * the new version, instead of going on with data in doubt.
   * `throwsAway` gives it new data whatever its state, and never one that was
   * given data of the original.
   */
  async update(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    versions: StackInstanceVersion[],
    {
      dataChecked = false,
      checkedAt,
      saveData = false,
      startsOver = false,
      throwsAway = false,
    }: {
      dataChecked?: boolean;
      checkedAt?: number;
      saveData?: boolean;
      startsOver?: boolean;
      throwsAway?: boolean;
    } = {},
  ): Promise<StackInstanceEntity> {
    const first = await this.visible(user, projectId, id, 'update');
    assertAwake(first);
    assertSamePullRequest(first, versions);
    const { snapshotSealed } = await this.instances.sealedOf(id);
    if (!snapshotSealed) throw instanceNotFound();
    const snapshot = this.copies.unseal(snapshotSealed);
    const builds = await this.reader.builds(snapshot);
    const chosen = chooseVersions(snapshot, versions.map(asAsked), builds);
    if (chosen.refused.length) throw stackCopyRefused(chosen.refused);
    const asked = pinned(
      versions,
      snapshot,
      chosen.versions.map((version) => ({ version })),
    );
    const changed = new Set(asked.map((v) => v.component));
    const changing = chosen.versions.filter((v) => changed.has(v.component));
    await this.copies.assertRunThere(snapshot, changing, first);
    if (saveData) {
      const members = await this.assertCanSave(first);
      const refused = await this.plans.whyNotUpdated(
        members,
        changing,
        snapshot,
        first.dependencyChoices,
        (await this.instances.dataOf(id))?.applied,
      );
      if (refused.length) throw stackCopyRefused(refused);
    }
    const again = this.startingAgain(
      ({ generation }) => dataChecked || generation === checkedAt,
      startsOver,
    );
    const anew = this.startingEmpty();
    return this.askUntil(first, async (instance) => {
      await this.assertMayBringCode(user, instance);
      if (throwsAway && instance.realData) {
        throw stackConflict(
          STACK_INSTANCE_REAL_DATA_CODE,
          'This temporary instance was given data of the original, so new commits never throw it away.',
        );
      }
      if (isStopped(instance.state) && !throwsAway) {
        await this.assertNotHalfGone(instance);
      }
      if (saveData && instance.state !== StackInstanceState.READY) {
        throw stackConflict(
          STACK_INSTANCE_CANNOT_SAVE_CODE,
          'Its data can be saved only while this temporary instance is ready.',
        );
      }
      return {
        ...(throwsAway ? await anew(instance) : await again(instance)),
        versions: [
          ...instance.versions.filter((v) => !changed.has(v.component)),
          ...asked,
        ],
        ...(saveData ? { saveData } : {}),
      };
    });
  }

  /**
   * Once more what it was asked last. `dataChecked` is a person saying that
   * the data is good after a release that may have left it half changed.
   */
  async retry(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    { dataChecked = false }: { dataChecked?: boolean } = {},
  ): Promise<StackInstanceEntity> {
    const first = await this.visible(user, projectId, id, 'update');
    const again = this.startingAgain(() => dataChecked);
    return this.askUntil(first, async (instance) => {
      const { state } = instance;
      if (!isStopped(state)) {
        throw stackConflict(
          STACK_INSTANCE_BUSY_CODE,
          state === StackInstanceState.READY
            ? 'This temporary instance is ready: there is nothing to try again.'
            : 'This temporary instance is being prepared already.',
        );
      }
      return again(instance);
    });
  }

  /**
   * Throws its data away and makes it again: empty, then the steps its
   * flui.yaml has for new data, sample data included. What was saved stays.
   */
  async recreateData(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<StackInstanceEntity> {
    return this.makeDataAgain(user, projectId, id, async () => ({
      dataFrom: 'empty',
    }));
  }

  /** All its volumes as they were saved before the last update that asked for it, and the versions that ran on them. */
  async restoreSavedData(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<StackInstanceEntity> {
    return this.makeDataAgain(user, projectId, id, async ({ clusterId }) => {
      const known = await this.instances.dataOf(id);
      const saved = savedIn(known);
      if (saved?.real) {
        const { snapshotSealed } = await this.instances.sealedOf(id);
        if (!snapshotSealed) throw instanceNotFound();
        await this.realData.assertMayPutBack(
          user,
          this.copies.unseal(snapshotSealed),
          { id, projectId, clusterId },
          saved.real.databases,
        );
      }
      if (saved) return { dataFrom: 'saved', versions: saved.versions };
      throw stackConflict(
        STACK_INSTANCE_NOTHING_SAVED_CODE,
        known?.saved
          ? NOT_WHOLE_SAVED
          : 'Nothing was saved of the data of this temporary instance.',
      );
    });
  }

  /** New databases with what is in those of the original now, prepared by the steps its flui.yaml has for copied data. */
  async recreateFromOriginal(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    ask: RealDataAsk,
  ): Promise<StackInstanceEntity> {
    const target = await this.targets.of(
      await this.visible(user, projectId, id, 'update'),
      projectId,
    );
    const realData = await this.realData.admit(user, target, ask);
    return this.makeDataAgain(user, projectId, id, async () => ({ realData }));
  }

  /** What copying the data of the original into this instance would be. */
  async foreseeFromOriginal(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    ask: RealDataAsk,
  ): Promise<{ foreseen: ForeseenRealData; confirm: string }> {
    const target = await this.targets.of(
      await this.visible(user, projectId, id, 'update'),
      projectId,
    );
    return {
      foreseen: await this.realData.foresee(user, target, ask),
      confirm: target.snapshot.source.name,
    };
  }

  private async makeDataAgain(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    wanted: (instance: StackInstanceEntity) => Promise<WantedWork>,
  ): Promise<StackInstanceEntity> {
    const first = await this.visible(user, projectId, id, 'update');
    let hasRoom = false;
    return this.askUntil(first, async (instance) => {
      const { state } = instance;
      if (!isStopped(state) && state !== StackInstanceState.READY) {
        throw stackConflict(
          STACK_INSTANCE_BUSY_CODE,
          'This temporary instance is being prepared. Wait until it is ready or has stopped.',
        );
      }
      const asked = await wanted(instance);
      if (isStopped(state) && !hasRoom) {
        await this.admission.assertRoomAgain(instance);
        hasRoom = true;
      }
      return asked;
    });
  }

  /** Code reads what it runs on, so a key that may not read real data may not bring any there. */
  private async assertMayBringCode(
    user: AuthenticatedUser,
    { id, realData }: StackInstanceEntity,
  ): Promise<void> {
    if (!user.temporaryInstancesOnly) return;
    if (!holdsOrAwaitsPeople(realData, await this.instances.dataOf(id))) return;
    throw new ForbiddenException(KEY_KEPT_FROM_ORIGINAL);
  }

  private membersOf(id: string): Promise<ApplicationEntity[]> {
    return this.applications.find({
      where: { stackInstanceId: id, deletedAt: IsNull() },
    });
  }

  private async assertCanSave({
    id,
  }: StackInstanceEntity): Promise<ApplicationEntity[]> {
    const members = await this.membersOf(id);
    if (members.some((a) => a.volumes?.length)) return members;
    throw stackConflict(
      STACK_INSTANCE_CANNOT_SAVE_CODE,
      'Nothing of this temporary instance keeps data on a volume, so there is nothing to save.',
    );
  }

  /** Another version would go on throwing away data nobody mentioned any more. */
  private async assertNotHalfGone({ id }: StackInstanceEntity): Promise<void> {
    if (!isHalfGone(await this.instances.dataOf(id))) return;
    throw stackConflict(
      STACK_INSTANCE_DATA_UNCERTAIN_CODE,
      'Its data was being replaced when it stopped, and some of the old data may be gone already. Try again first, so that its data is whole, and then change its versions. If what was saved can no longer be read, start again with empty data instead.',
    );
  }

  /** What one that stopped needs before it goes on: its data vouched for, and room, looked for once. */
  private startingAgain(
    isChecked: (instance: StackInstanceEntity) => boolean,
    startsOver = false,
  ) {
    let hasRoom = false;
    return async (
      instance: StackInstanceEntity,
    ): Promise<Pick<WantedWork, 'dataChecked' | 'dataFrom'>> => {
      if (!isStopped(instance.state)) return {};
      let anew = false;
      const dataChecked = isChecked(instance);
      const data = await this.instances.dataOf(instance.id);
      if (data?.real?.state === 'cleared') {
        throw stackConflict(
          STACK_INSTANCE_REAL_DATA_REMOVED_CODE,
          'What was copied of the original into this temporary instance was removed, so there is nothing to go on with. Ask for the data of the original again, or create the data empty.',
        );
      }
      if (instance.state === StackInstanceState.NEEDS_CHECK && !dataChecked) {
        anew = startsOver && isUnused(data, instance.dataWanted);
        if (!anew && !mayRepeat(data, instance.dataWanted)) {
          throw dataUncertain(instance);
        }
      }
      if (!hasRoom) await this.admission.assertRoomAgain(instance);
      hasRoom = true;
      return anew ? { dataFrom: 'empty' } : { dataChecked };
    };
  }

  /** Its data goes, whatever is in it, so nobody has to vouch for it. */
  private startingEmpty() {
    let hasRoom = false;
    return async (
      instance: StackInstanceEntity,
    ): Promise<Pick<WantedWork, 'dataFrom'>> => {
      if (isStopped(instance.state) && !hasRoom) {
        await this.admission.assertRoomAgain(instance);
        hasRoom = true;
      }
      return { dataFrom: 'empty' };
    };
  }

  /**
   * Asked twice it is one removal. `lastBackup` backs up its databases first,
   * and tries again on one whose backup could not be made; false goes on
   * without it, also there. Left out, it is as it was before there were any.
   */
  async remove(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    { lastBackup, keyId }: { lastBackup?: boolean; keyId?: string } = {},
  ): Promise<StackInstanceEntity> {
    const first = await this.visible(user, projectId, id, 'delete');
    if (lastBackup) {
      await this.lastBackups.removeWith(first, lastBackupFor(user, keyId));
    } else if (lastBackup === false) {
      await this.lastBackups.removeWithout(first);
    } else if (!isToldToGo(first)) {
      await this.instances.requestRemoval(id);
    }
    const instance = await this.instances.findById(id);
    await this.wake(instance);
    return instance;
  }

  async extend(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    expiresAt: Date,
  ): Promise<StackInstanceEntity> {
    const first = await this.visible(user, projectId, id, 'extend');
    if (isToldToGo(first)) throw instanceLeaving();
    await this.admission.extend(id, expiresAt);
    return this.instances.findById(id);
  }

  async get(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<InstanceView> {
    return this.views.of(user, await this.visible(user, projectId, id, 'read'));
  }

  private async askUntil(
    first: StackInstanceEntity,
    wanted: (instance: StackInstanceEntity) => Promise<WantedWork>,
  ): Promise<StackInstanceEntity> {
    let instance = first;
    for (let attempt = 0; attempt < TRIES; attempt++) {
      if (!isWanted(instance.state)) throw instanceLeaving();
      assertAwake(instance);
      const asked = await this.work.ask(instance, await wanted(instance));
      instance = await this.instances.findById(instance.id);
      if (!instance) throw instanceNotFound();
      if (!asked) continue;
      await this.wake(instance);
      return instance;
    }
    throw stackConflict(
      STACK_INSTANCE_BUSY_CODE,
      'This temporary instance is changing right now. Try again.',
    );
  }

  /** What is recorded is done even when nobody can be told now: the periodic round finds it. */
  private async wake({ id, state }: StackInstanceEntity): Promise<void> {
    const settled = [
      StackInstanceState.READY,
      StackInstanceState.ASLEEP,
      StackInstanceState.FAILED,
      StackInstanceState.NEEDS_CHECK,
      StackInstanceState.REMOVED,
    ];
    if (settled.includes(state)) return;
    await this.queue
      .now(id)
      .catch((error: Error) =>
        this.logger.warn(`Instance ${id} waits for a round: ${error.message}`),
      );
  }

  /** The instance of this project, for whoever may do `act` with it. */
  async visible(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    act: InstanceAct,
  ): Promise<StackInstanceEntity> {
    const instance = await this.instances.findById(id);
    if (!instance) throw instanceNotFound();
    if (instance.projectId !== projectId) throw instanceNotFound();
    if (
      act !== 'delete' &&
      !(await this.access.canOnInstance(user, 'read', instance))
    ) {
      throw instanceNotFound();
    }
    await this.access.assertCanOnInstance(user, act, instance);
    if (act === 'update') await this.assertMayBringCode(user, instance);
    return instance;
  }
}
