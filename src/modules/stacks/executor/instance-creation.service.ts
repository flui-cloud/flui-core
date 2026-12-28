import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { keysOfOriginal } from '../core/copy-keys.core';
import type { CopyAnswers, CopyRemap } from '../core/copy-remap.core';
import type { ForkCopy } from '../core/fork-snapshot.core';
import {
  type InstanceNetwork,
  sharedThrough,
} from '../core/instance-settings.core';
import { withOriginals } from '../core/data-keys.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import { instanceNamespace } from '../core/stack-instance-names.core';
import { DefinitionsService } from '../data/definitions/definitions.service';
import {
  RealDataAsk,
  RealDataCheckService,
} from '../data/real/real-data-check.service';
import {
  StackInstanceDependencyChoice,
  StackInstanceEntity,
  StackInstanceOrigin,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import {
  InstanceSettingsService,
  assertMadeSo,
} from '../services/instance-settings.service';
import {
  StackCopyService,
  assertPossible,
} from '../services/stack-copy.service';
import { StackInstanceAdmissionService } from '../services/stack-instance-admission.service';
import { assertSameData } from '../stack-errors';
import { asAsked, pinned } from './instance-asked.core';
import { wordsOf } from '../core/copy-notes.core';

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

export interface CreatedInstance {
  instance: StackInstanceEntity;
  created: boolean;
  /** What its stack says of its instances and does not hold for this one. */
  notes: string[];
}

/** Six characters, as a real one, so the names that come out are as long. */
export const REHEARSED_CODE = '000000';

/** Records a new temporary instance, or finds the one the same key gave before. */
@Injectable()
export class InstanceCreationService {
  constructor(
    private readonly work: InstanceWorkRepository,
    private readonly admission: StackInstanceAdmissionService,
    private readonly copies: StackCopyService,
    private readonly access: ApplicationAccessService,
    private readonly encryption: EncryptionService,
    private readonly realData: RealDataCheckService,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly definitions: DefinitionsService,
    private readonly settings: InstanceSettingsService,
  ) {}

  /** What cannot be copied is refused here, before anything is recorded. */
  async create(
    user: AuthenticatedUser,
    input: CreateInstance,
  ): Promise<CreatedInstance> {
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
    const { settings, noted } = await this.settings.resolve(user, {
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
    return { ...answer, notes: answer.created ? wordsOf(noted) : [] };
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
