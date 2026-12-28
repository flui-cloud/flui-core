import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import {
  ApplicationAccessService,
  InstanceAct,
} from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ceilingWithholds } from '../../auth/utils/credential-ceiling.util';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  InfrastructureOperationEntity,
  OperationStatus,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { keysOfOriginal } from '../core/copy-keys.core';
import type { CopyAnswers, CopyRemap } from '../core/copy-remap.core';
import type { ForkCopy } from '../core/fork-snapshot.core';
import { chooseVersions } from '../core/copy-versions.core';
import {
  type InstanceNetwork,
  sharedThrough,
} from '../core/instance-settings.core';
import { dataKeysOf, withOriginals } from '../core/data-keys.core';
import { holdsOrAwaitsPeople } from '../core/real-data-held.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import { instanceNamespace } from '../core/stack-instance-names.core';
import {
  StackInstanceState,
  isWanted,
} from '../core/stack-instance-state.core';
import {
  InstanceData,
  NOT_WHOLE_SAVED,
  InstanceDataView,
  dataView,
  isHalfGone,
  isUnused,
  mayRepeat,
  savedIn,
} from '../data/instance-data.core';
import { DefinitionsService } from '../data/definitions/definitions.service';
import type { ForeseenRealData } from '../data/real/real-data.core';
import {
  RealDataAsk,
  RealDataCheckService,
  RealDataTarget,
} from '../data/real/real-data-check.service';
import { notKeptOf } from '../data/not-kept.core';
import {
  StackInstanceDependencyChoice,
  StackInstanceEntity,
  StackInstanceOrigin,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import {
  InstanceWorkRepository,
  WantedWork,
} from '../repositories/instance-work.repository';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import {
  InstanceSettingsService,
  assertMadeSo,
} from '../services/instance-settings.service';
import { StackCopyReader } from '../services/stack-copy-reader.service';
import {
  StackCopyService,
  assertPossible,
} from '../services/stack-copy.service';
import { StackInstanceAdmissionService } from '../services/stack-instance-admission.service';
import {
  KEY_KEPT_FROM_ORIGINAL,
  STACK_INSTANCE_BUSY_CODE,
  STACK_INSTANCE_CANNOT_SAVE_CODE,
  STACK_INSTANCE_DATA_UNCERTAIN_CODE,
  STACK_INSTANCE_NOTHING_SAVED_CODE,
  STACK_INSTANCE_OF_FORK_CODE,
  STACK_INSTANCE_OPEN_CODE,
  STACK_INSTANCE_REAL_DATA_CODE,
  STACK_INSTANCE_REAL_DATA_REMOVED_CODE,
  assertSameData,
  notBuilt,
  instanceAsleep,
  instanceLeaving,
  instanceNotFound,
  instanceWaking,
  stackConflict,
  stackCopyRefused,
} from '../stack-errors';
import { isToldToGo } from '../last-backup/last-backup.core';
import { lastBackupFor } from '../last-backup/last-backup-plan.service';
import { LastBackupRequestsService } from '../last-backup/last-backup-requests.service';
import { isWaking } from '../sleep/instance-sleep.core';
import {
  AttemptFacts,
  InstanceAttemptsService,
} from './instance-attempts.service';
import { InstanceQueue } from './instance-queue.service';

export interface CreateInstance {
  projectId: string;
  stackId: string;
  clusterId: string;
  origin: StackInstanceOrigin;
  /** The same key gives back the same instance, for as long as it is wanted. */
  originKey?: string;
  /** One for each component that should not run what the stack runs. */
  versions?: StackInstanceVersion[];
  dependencyChoices?: StackInstanceDependencyChoice[];
  answers?: CopyAnswers;
  /** It runs code of another repository, and takes nothing of the stack along. */
  fork?: ForkCopy;
  /** Fills its databases from those of the original, for whoever may copy its data. */
  realData?: RealDataAsk;
  /** A person asks for it themselves: its brokers are set up as those of the original, if they may copy its data. */
  definitions?: { keyId?: string };
  expiresAt?: Date;
  /** What it may reach, and whether its addresses ask for a sign-in. What its stack says when left out. */
  network?: InstanceNetwork;
  signIn?: boolean;
}

export interface InstanceView {
  instance: StackInstanceEntity;
  /** What is being done for what is asked of it now, or was; null until that begins. */
  attempt: {
    operationId: string;
    status: OperationStatus;
    progress: number;
    waitingFor: string[];
    trouble: string | null;
    error: string | null;
  } | null;
  components: Array<{
    applicationId: string;
    name: string;
    status: ApplicationStatus;
  }>;
  /** The steps that ran on its data, with their output, and what is saved of it. */
  data: InstanceDataView;
}

const TRIES = 3;
/** Six characters, as a real one, so the names that come out are as long. */
export const REHEARSED_CODE = '000000';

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
    private readonly attempts: InstanceAttemptsService,
    private readonly encryption: EncryptionService,
    private readonly queue: InstanceQueue,
    private readonly realData: RealDataCheckService,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly definitions: DefinitionsService,
    private readonly settings: InstanceSettingsService,
    private readonly lastBackups: LastBackupRequestsService,
  ) {}

  /** What cannot be copied is refused here, before anything is recorded. */
  async create(
    user: AuthenticatedUser,
    input: CreateInstance,
  ): Promise<{
    instance: StackInstanceEntity;
    created: boolean;
    /** What its stack says of its instances and does not hold for this one. */
    notes: string[];
  }> {
    const { projectId, stackId, clusterId, originKey } = input;
    const asked = { network: input.network, signIn: input.signIn };
    const place = { projectId, clusterId };
    const requestedBy = ownerUserIdFor(user.userId);
    await this.access.assertCanOnInstance(user, 'create', {
      ...place,
      requestedBy,
    });
    await this.access.assertCanCreate(user, { ...place, inInstance: true });
    const stack = await this.copies.openForCopy(user, projectId, stackId);
    const known = originKey && (await this.work.byOrigin(stack.id, originKey));
    if (known) {
      assertSameData(known, !!input.realData, input.origin.via);
      assertMadeSo(known, asked);
      await this.wake(known);
      return { instance: known, created: false, notes: [] };
    }
    await this.copies.assertMayUse(user, input.dependencyChoices);

    if (input.fork && !input.origin.pullRequest?.fork) {
      throw new Error('An instance of a fork has to say that it is one');
    }
    if (input.fork && input.realData) {
      throw new Error('An instance of a fork never takes real data');
    }
    const carries = input.realData?.dataKeys?.filter(
      (k) => k.use === 'original',
    );
    const { snapshot, answers } = this.copies.takenBy(
      input.fork,
      await this.copies.photograph(stack.id),
      withOriginals(input.answers ?? {}, carries),
    );
    const remap = await this.copies.remapAt(
      snapshot,
      {
        destination: {
          kind: 'instance',
          code: REHEARSED_CODE,
          namespace: instanceNamespace(snapshot.source.slug, REHEARSED_CODE),
          ...place,
          dependencyChoices: input.dependencyChoices,
        },
        versions: (input.versions ?? []).map(asAsked),
        answers,
      },
      { originKey, requestedBy },
    );
    remap.refused.push(...keysOfOriginal(remap, carries));
    assertPossible(await this.copies.rehearse(snapshot, remap, user));
    await this.assertMayCarry(user, snapshot, remap, place);
    const { settings, notes } = await this.settings.resolve(user, {
      clusterId,
      asked,
      defaults: stack.instanceDefaults,
      via: input.origin.via,
      realData: !!input.realData,
      fork: !!input.origin.pullRequest?.fork,
      carriesKeys: remap.carriesSourceKeys,
      shares: sharedThrough(remap.shared, input.dependencyChoices),
    });
    const versions = pinned(input.versions ?? [], snapshot, remap.components);
    const realData =
      input.realData &&
      (await this.realData.admit(
        user,
        {
          snapshot,
          versions: remap.components.flatMap((c) => c.version ?? []),
          ...place,
          dependencyChoices: input.dependencyChoices,
        },
        input.realData,
      ));

    // Code of another repository is not told how the original is set up.
    const definitions =
      input.definitions && !input.fork && !input.origin.pullRequest?.fork
        ? await this.definitions.askOf(
            user,
            snapshot,
            place,
            input.definitions.keyId,
          )
        : undefined;

    const answer = await this.admission.request({
      stackId: stack.id,
      clusterId,
      origin: { ...input.origin, carriesKeys: remap.carriesSourceKeys },
      originKey,
      requestedBy,
      versions,
      dependencyChoices: input.dependencyChoices,
      expiresAt: input.expiresAt,
      snapshotSealed: this.copies.seal(snapshot),
      answersSealed: Object.keys(answers).length
        ? this.encryption.encrypt(JSON.stringify(answers))
        : undefined,
      ...(realData ? { realData } : {}),
      ...(definitions ? { definitions } : {}),
      ...(settings ? { settings } : {}),
    });
    assertSameData(answer.instance, !!input.realData, input.origin.via);
    if (!answer.created) assertMadeSo(answer.instance, asked);
    await this.wake(answer.instance);
    return { ...answer, notes: answer.created ? notes : [] };
  }

  /**
   * Other versions for the components named; the others keep the one they have.
   * `dataChecked` as in `retry`: a new version alone does not make the data good.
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
      saveData = false,
      startsOver = false,
      throwsAway = false,
    }: {
      dataChecked?: boolean;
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
    await this.copies.assertRunThere(
      snapshot,
      chosen.versions.filter((v) => changed.has(v.component)),
      first,
    );
    if (saveData) await this.assertCanSave(first);
    const again = this.startingAgain(dataChecked, startsOver);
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
    const again = this.startingAgain(dataChecked);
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
    const target = await this.targetOf(user, projectId, id);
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
    const target = await this.targetOf(user, projectId, id);
    return {
      foreseen: await this.realData.foresee(user, target, ask),
      confirm: target.snapshot.source.name,
    };
  }

  private async targetOf(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<RealDataTarget> {
    const instance = await this.visible(user, projectId, id, 'update');
    if (!isWanted(instance.state)) throw instanceLeaving();
    if (instance.origin?.pullRequest?.fork) {
      throw stackConflict(
        STACK_INSTANCE_OF_FORK_CODE,
        'This temporary instance runs code of another repository, so real data is never copied into it.',
      );
    }
    if (instance.settings?.signIn === false) {
      throw stackConflict(
        STACK_INSTANCE_OPEN_CODE,
        'Anybody can open the addresses of this temporary instance without a sign-in, so real data is never copied into it. Make another one with the data of the original.',
      );
    }
    const { snapshotSealed, answersSealed } = await this.instances.sealedOf(id);
    if (!snapshotSealed) throw instanceNotFound();
    const snapshot = this.copies.unseal(snapshotSealed);
    const answers: CopyAnswers = answersSealed
      ? JSON.parse(this.encryption.decrypt(answersSealed))
      : {};
    const applications = await this.applications.find({
      where: { stackInstanceId: id, deletedAt: IsNull() },
    });
    return {
      snapshot,
      versions: chooseVersions(snapshot, instance.versions).versions,
      projectId,
      clusterId: instance.clusterId,
      dependencyChoices: instance.dependencyChoices,
      made: {
        applications,
        carries: dataKeysOf(snapshot).filter(
          (k) => answers[k.component]?.[k.variable]?.use === 'source',
        ),
      },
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

  private async assertCanSave({ id }: StackInstanceEntity): Promise<void> {
    const members = await this.membersOf(id);
    if (members.some((a) => a.volumes?.length)) return;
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
  private startingAgain(dataChecked: boolean, startsOver = false) {
    let hasRoom = false;
    return async (
      instance: StackInstanceEntity,
    ): Promise<Pick<WantedWork, 'dataChecked' | 'dataFrom'>> => {
      if (!isStopped(instance.state)) return {};
      let anew = false;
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
    const instance = await this.visible(user, projectId, id, 'read');
    const [attempt, members, data] = await Promise.all([
      this.attempts.latest(id),
      this.applications.find({
        where: { stackInstanceId: id, deletedAt: IsNull() },
        order: { componentName: 'ASC' },
      }),
      this.instances.dataOf(id),
    ]);
    return {
      instance,
      attempt:
        attempt && generationOf(attempt) === instance.generation
          ? attemptView(attempt)
          : null,
      components: members.map((a) => ({
        applicationId: a.id,
        name: a.componentName,
        status: a.status,
      })),
      data: dataView(
        data,
        await this.readableData(user, members, data),
        !!user.temporaryInstancesOnly,
        await this.notKept(instance, members, data),
      ),
    };
  }

  private async notKept(
    { id }: StackInstanceEntity,
    members: ApplicationEntity[],
    data: InstanceData | null,
  ): Promise<string[]> {
    const { snapshotSealed } = await this.instances.sealedOf(id);
    if (!snapshotSealed) return [];
    return notKeptOf(members, this.copies.unseal(snapshotSealed), data);
  }

  /** What a step printed is data of its application, as its logs are. */
  private async readableData(
    user: AuthenticatedUser,
    members: ApplicationEntity[],
    data: InstanceData | null,
  ): Promise<Set<string>> {
    const readable = new Set<string>();
    if (ceilingWithholds(user, IAM_PERMISSION.DATA_ACCESS)) return readable;
    for (const app of members) {
      if (!data?.runs.some((r) => r.component === app.id)) continue;
      if (await this.access.can(user, IAM_PERMISSION.DATA_ACCESS, app)) {
        readable.add(app.id);
      }
    }
    return readable;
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

  /** A key of the original is data of it: taking one along asks for the same as copying its data. */
  private async assertMayCarry(
    user: AuthenticatedUser,
    snapshot: StackSnapshot,
    { carriesSourceKeys, components }: CopyRemap,
    place: { projectId: string; clusterId: string },
  ): Promise<void> {
    if (!carriesSourceKeys) return;
    const from = components.filter((c) =>
      c.variables.some((v) => v.answer?.use === 'source'),
    );
    const sources = await this.applications.find({
      where: { id: In(from.map((c) => c.source.applicationId)) },
    });
    if (sources.length < from.length) {
      throw new ForbiddenException(
        `An application of ${snapshot.source.name} was removed meanwhile, so its values cannot be taken along.`,
      );
    }
    await this.access.assertCanCopyData(user, sources, {
      ...place,
      instance: {},
    });
  }
}

function assertAwake(instance: StackInstanceEntity): void {
  if (instance.state === StackInstanceState.ASLEEP) throw instanceAsleep();
  if (isWaking(instance)) throw instanceWaking();
}

/** One that runs code of another repository never runs anything built for the stack beside it. */
function assertSamePullRequest(
  { origin }: StackInstanceEntity,
  versions: StackInstanceVersion[],
): void {
  const { fork, number, repository } = origin?.pullRequest ?? {};
  if (!fork) return;
  const same = (v: StackInstanceVersion) =>
    v.from === 'pull_request' &&
    v.ref === String(number) &&
    v.commit &&
    v.image;
  if (versions.every(same)) return;
  throw stackConflict(
    STACK_INSTANCE_OF_FORK_CODE,
    `This temporary instance runs pull request #${number} of ${repository}, whose code is of another repository. It only takes new commits of that pull request.`,
  );
}

export const isStopped = (state: StackInstanceState): boolean =>
  state === StackInstanceState.NEEDS_CHECK ||
  state === StackInstanceState.FAILED;

/**
 * Which image a version is, is for Flui to say and never for whoever asks. That
 * of a pull request comes with the commit Flui built it from.
 */
const asAsked = ({
  component,
  from,
  ref,
  commit,
  image,
}: StackInstanceVersion): StackInstanceVersion => ({
  component,
  from,
  ref,
  ...(from === 'pull_request' && commit && image ? { image } : {}),
});

function pinned(
  asked: StackInstanceVersion[],
  snapshot: StackSnapshot,
  components: Array<{
    version: {
      applicationId: string;
      ref: string;
      image: StackInstanceVersion['image'] | null;
    } | null;
  }>,
): StackInstanceVersion[] {
  return asked.map((version) => {
    const { applicationId, label } = snapshot.components.find(
      (c) => c.label === version.component || c.name === version.component,
    );
    const found = components.find(
      (c) => c.version?.applicationId === applicationId,
    ).version;
    if (!found.image) {
      throw notBuilt(label, version);
    }
    return {
      component: label,
      from: version.from,
      ref: found.ref,
      ...(version.commit ? { commit: version.commit } : {}),
      image: found.image,
    };
  });
}

const dataUncertain = ({ lastError }: StackInstanceEntity) =>
  stackConflict(
    STACK_INSTANCE_DATA_UNCERTAIN_CODE,
    lastError ??
      'The data of this temporary instance may be half changed. Look at it, then try again and confirm that it is good.',
  );

const generationOf = ({ metadata }: InfrastructureOperationEntity): number =>
  (metadata as unknown as AttemptFacts).generation;

function attemptView(
  op: InfrastructureOperationEntity,
): InstanceView['attempt'] {
  const { waitingFor, trouble } = op.metadata as unknown as AttemptFacts;
  const open = !op.completedAt;
  return {
    operationId: op.id,
    status: op.status,
    progress: op.progress,
    waitingFor: (open && waitingFor) || [],
    trouble: (open && trouble) || null,
    error: op.errorMessage ?? null,
  };
}
