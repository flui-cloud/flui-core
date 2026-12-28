import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  InfrastructureOperationEntity,
  OperationStatus,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { StackCloning, awaitsRealData } from '../core/stack-cloning.core';
import { needOf } from '../core/instance-room.core';
import { newInstanceCode } from '../core/stack-instance-names.core';
import { chooseVersions } from '../core/copy-versions.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import type { DefinitionsAsk } from '../data/definitions/definitions.core';
import { DefinitionsService } from '../data/definitions/definitions.service';
import {
  asRecorded,
  keysOfTaken,
  takenIn,
} from '../data/real/data-choice.core';
import {
  RealDataAsk,
  RealDataCheckService,
  RealDataTarget,
} from '../data/real/real-data-check.service';
import { AskedRealData } from '../data/real/real-data.core';
import {
  CloneStackDto,
  PlanCloneWithDataDto,
  StackCloneDto,
  StackClonePlanDto,
  StackCloneWithDataPlanDto,
} from '../dto/stack-clone.dto';
import {
  RealDataPlanDto,
  realDataAskOf,
  realDataPlanDto,
} from '../dto/stack-real-data.dto';
import { withCopied } from '../dto/stack-copy.dto';
import { dependencyChoicesOf } from '../dto/stack-copy-request.dto';
import { CloneQueue } from '../executor/clone-queue.service';
import { CopyRowsService } from '../executor/copy-rows.service';
import { REHEARSED_CODE } from '../executor/stack-instances.service';
import {
  CloningStack,
  StackCloningRepository,
  realDataAsked,
} from '../repositories/stack-cloning.repository';
import {
  STACK_INSTANCE_BUSY_CODE,
  STACK_INSTANCE_DATA_UNCERTAIN_CODE,
  STACK_INSTANCE_REAL_DATA_REMOVED_CODE,
  stackConflict,
  stackNotFound,
} from '../stack-errors';
import { ownedCopy, sharedBy, record, busy } from './clone-records';
import {
  ClonePlansService,
  planned,
  originalsIn,
  targetOf,
} from './clone-plans.service';
import { CloneViewsService } from './clone-views.service';
import { StackCopyService, assertPossible } from './stack-copy.service';
import { StackMembershipService } from './stack-membership.service';
import { StacksService } from './stacks.service';

/**
 * Permanent copies of a stack: ordinary applications of a project from the
 * first moment, made without data unless somebody asks for that of the
 * original. Everything they are is recorded in one go
 * here; the executor starts them.
 */
@Injectable()
export class StackClonesService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly stacks: StacksService,
    private readonly copies: StackCopyService,
    private readonly access: ApplicationAccessService,
    private readonly membership: StackMembershipService,
    private readonly rows: CopyRowsService,
    private readonly clones: StackCloningRepository,
    private readonly queue: CloneQueue,
    private readonly realData: RealDataCheckService,
    private readonly definitions: DefinitionsService,
    private readonly plans: ClonePlansService,
    private readonly views: CloneViewsService,
  ) {}

  async plan(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: CloneStackDto,
  ): Promise<StackClonePlanDto> {
    const foreseen = await this.plans.foresee(
      user,
      projectId,
      stackId,
      dto,
      () => REHEARSED_CODE,
    );
    return planned(foreseen);
  }

  /** The same, with the databases of the original: what is in them, what becomes of it, and why it cannot be copied. */
  async planWithData(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: PlanCloneWithDataDto,
  ): Promise<StackCloneWithDataPlanDto> {
    const ask = realDataAskOf(dto);
    const foreseen = await this.plans.foresee(
      user,
      projectId,
      stackId,
      dto,
      () => REHEARSED_CODE,
      ask.dataKeys,
    );
    const real = await this.realData.foresee(
      user,
      targetOf(foreseen, dto),
      ask,
    );
    const { projectId: toProject, clusterId } = foreseen.remap.destination;
    const plan = planned(
      foreseen,
      await this.definitions.withheld(user, foreseen.snapshot, {
        projectId: toProject,
        clusterId,
        permanent: true,
      }),
    );
    return {
      ...plan,
      creates: withCopied(plan.creates, real),
      possible: plan.possible && !real.refused.length,
      realData: realDataPlanDto(real, foreseen.snapshot.source.name),
    };
  }

  /** Whatever stands in its way is refused before anything is recorded. */
  async create(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: CloneStackDto,
    ask?: RealDataAsk,
  ): Promise<StackCloneDto> {
    const foreseen = await this.plans.foresee(
      user,
      projectId,
      stackId,
      dto,
      newInstanceCode,
      ask?.dataKeys,
    );
    const { snapshot, remap, blocked, addresses, connections } = foreseen;
    assertPossible(remap);
    if (blocked.length) throw blocked[0];
    const { destination } = remap;
    const place = {
      projectId: destination.projectId,
      clusterId: destination.clusterId,
    };
    await this.access.assertCanCreate(user, place);
    const asked =
      ask && (await this.realData.admit(user, targetOf(foreseen, dto), ask));
    const definitions =
      asked && (await this.definitionsFor(user, snapshot, place, ask));

    const copied = ownedCopy(
      await this.copies.settle(snapshot, remap),
      addresses,
      connections,
    );
    await this.copies.assertClean(
      snapshot,
      remap,
      copied.components.map((c) => this.copies.manifestsOf(c)),
    );
    const createdBy = ownerUserIdFor(user.userId);
    const cloning: Omit<StackCloning, 'operationId'> = {
      snapshot: this.copies.seal(snapshot),
      versions: remap.components.flatMap(({ version }) =>
        version.from === 'current'
          ? []
          : [
              {
                component: version.component,
                from: version.from,
                ref: version.ref,
                image: version.image,
              },
            ],
      ),
      from: {
        stackId,
        name: snapshot.source.name,
        clusterId: snapshot.source.clusterId,
      },
      requestedBy: createdBy,
      state: 'making',
      attempt: 1,
      applicationIds: copied.components.map((c) => c.application.id),
      installIds: copied.installs.map((i) => i.id),
      ...(asked
        ? {
            ...realDataAsked(asked, 1, definitions),
            namespace: destination.namespace,
            code: destination.code,
            dependencyChoices: dependencyChoicesOf(dto.dependencyChoices),
            keysTaken: originalsIn(ask.dataKeys),
          }
        : {}),
    };
    const id = randomUUID();
    await this.rows.save(
      snapshot,
      copied,
      destination,
      { stackId: id, userId: createdBy, email: user.email },
      async (manager) => {
        const stack = { id, name: dto.name, ...place };
        const operationId = await record(manager, stack, cloning);
        await this.membership.openClone(manager, {
          ...stack,
          createdBy,
          sharedDependencies: sharedBy(snapshot, remap),
          cloning: { ...cloning, operationId },
        });
      },
    );
    await this.queue.wake(id);
    return this.views.shown(await this.clones.find(id), null);
  }

  async progress(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ): Promise<StackCloneDto> {
    const { id, clusterId, name, components, saved } = await this.stacks.get(
      user,
      projectId,
      stackId,
    );
    if (!saved) throw stackNotFound();
    const readable = new Set(
      components.flatMap((c) => c.applications.map((a) => a.id)),
    );
    const stack = await this.clones.find(id);
    if (stack) return this.views.shown(stack, readable, user);
    const setUp = await this.views.setUpOf(user, id);
    return {
      stackId: id,
      projectId,
      clusterId,
      name,
      state: null,
      copyOf: null,
      reachesOriginal: null,
      operationId: null,
      progress: 100,
      waitingFor: [],
      trouble: null,
      error: null,
      realData: null,
      steps: setUp,
      copiesDataAgain: false,
      components: components.flatMap((c) =>
        c.applications.map((a) => ({
          applicationId: a.id,
          name: a.componentName,
          status: a.status,
        })),
      ),
    };
  }

  /** `dataChecked` is a person saying the data is good after a release that may have left it half changed. */
  async retry(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dataChecked = false,
  ): Promise<StackCloneDto> {
    const { stack, apps } = await this.opened(
      user,
      projectId,
      stackId,
      IAM_PERMISSION.APP_DEPLOY,
    );
    const { state, error, from } = stack.cloning;
    if (state === 'making' || state === 'leaving') throw busy(state);
    if (awaitsRealData(stack.cloning)) {
      throw stackConflict(
        STACK_INSTANCE_REAL_DATA_REMOVED_CODE,
        `The data of ${from.name} is not in this copy, so there is nothing to go on with. Ask for it to be copied again, or give the copy up.`,
      );
    }
    if (state === 'needs_check' && !dataChecked) {
      throw stackConflict(
        STACK_INSTANCE_DATA_UNCERTAIN_CODE,
        error ??
          'The data of this copy may be half changed. Look at it, then try again and confirm that it is good.',
      );
    }
    await this.goOn(stack, apps, dataChecked);
    return this.progress(user, projectId, stackId);
  }

  /** What copying the data of the original once more would be, for one that stopped before it had it. */
  async planDataAgain(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    ask: RealDataAsk,
  ): Promise<RealDataPlanDto> {
    const again = await this.dataAgain(user, projectId, stackId, ask);
    return realDataPlanDto(
      await this.realData.foresee(user, again.target, again.ask),
      again.target.snapshot.source.name,
    );
  }

  /** Asked as the first time, by whoever asks now. */
  async copyDataAgain(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    ask: RealDataAsk,
  ): Promise<StackCloneDto> {
    const again = await this.dataAgain(user, projectId, stackId, ask, true);
    const asked = await this.realData.admit(user, again.target, again.ask);
    const { snapshot } = again.target;
    await this.goOn(again.stack, again.apps, false, {
      asked,
      definitions: await this.definitionsFor(user, snapshot, again.stack, ask),
    });
    return this.progress(user, projectId, stackId);
  }

  private definitionsFor(
    user: AuthenticatedUser,
    snapshot: StackSnapshot,
    { projectId, clusterId }: { projectId: string; clusterId: string },
    { keyId }: RealDataAsk,
  ): Promise<DefinitionsAsk | undefined> {
    const to = { projectId, clusterId, permanent: true as const };
    return this.definitions.askOf(user, snapshot, to, keyId);
  }

  private async dataAgain(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    ask: RealDataAsk,
    isAsked = false,
  ) {
    const { stack, apps } = await this.opened(
      user,
      projectId,
      stackId,
      IAM_PERMISSION.APP_DEPLOY,
    );
    const { cloning, clusterId } = stack;
    const { state, realData, data, keysTaken = [] } = cloning;
    if (state === 'making' || state === 'leaving') throw busy(state);
    if (!awaitsRealData(cloning)) {
      throw stackConflict(
        STACK_INSTANCE_BUSY_CODE,
        realData
          ? 'The data of the original is in this copy already. Try the copy again to go on with it.'
          : 'This copy is made without data. Give it up and make another one to have the data of the original.',
      );
    }
    const snapshot = this.copies.unseal(cloning.snapshot);
    const target: RealDataTarget = {
      snapshot,
      versions: chooseVersions(snapshot, cloning.versions).versions,
      projectId,
      clusterId,
      dependencyChoices: cloning.dependencyChoices,
      permanent: true,
      made: {
        applications: apps,
        carries: keysTaken,
        hasData: !!data && data.real?.state !== 'cleared',
      },
    };
    const other = ask.databases ?? [];
    const before = asRecorded(snapshot, realData.databases) ?? [];
    // What is asked for has to say it all, so only a plan is completed.
    const databases =
      isAsked && other.length
        ? other
        : [
            ...other,
            ...before.filter(
              (was) => !other.some((c) => c.component === was.component),
            ),
          ];
    // One of data that starts empty now is not asked for any more.
    const needed = keysOfTaken(snapshot, takenIn(snapshot, databases));
    const dataKeys = ask.dataKeys?.length
      ? ask.dataKeys
      : (realData.reencrypt ?? [])
          .filter((k) =>
            needed.some(
              (n) => n.component === k.component && n.variable === k.variable,
            ),
          )
          .map((k) => ({ ...k, use: 'reencrypt' as const }));
    return { stack, apps, target, ask: { ...ask, databases, dataKeys } };
  }

  private async goOn(
    { id, clusterId, cloning: { attempt } }: CloningStack,
    apps: ApplicationEntity[],
    dataChecked: boolean,
    realData?: { asked: AskedRealData; definitions?: DefinitionsAsk },
  ): Promise<void> {
    const missing = apps.filter((a) => a.status !== ApplicationStatus.RUNNING);
    if (missing.length) {
      const { refused } = await this.plans.roomFor(clusterId, needOf(missing));
      if (refused) throw refused;
    }
    const asked = await this.clones.again(
      id,
      attempt,
      dataChecked,
      (manager, { cloning, ...row }) =>
        record(manager, row, { ...cloning, attempt: attempt + 1 }),
      realData?.asked,
      realData?.definitions,
    );
    if (!asked) throw busy('making');
    await this.queue.wake(id);
  }

  /** Takes back what was made for the copy, and only that. Asked twice it is one removal. */
  async abandon(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ): Promise<StackCloneDto> {
    const { stack } = await this.opened(
      user,
      projectId,
      stackId,
      IAM_PERMISSION.APP_DELETE,
    );
    await this.clones.giveUp(stackId);
    await this.db.manager.update(
      InfrastructureOperationEntity,
      {
        id: stack.cloning.operationId,
        status: In([OperationStatus.PENDING, OperationStatus.IN_PROGRESS]),
      },
      {
        status: OperationStatus.CANCELLED,
        errorMessage: 'The copy was given up.',
        completedAt: new Date(),
      },
    );
    await this.queue.wake(stackId);
    const { components } = await this.stacks.get(user, projectId, stackId);
    const now = await this.clones.find(stackId);
    return this.views.shown(
      now ?? { ...stack, cloning: { ...stack.cloning, state: 'leaving' } },
      new Set(components.flatMap((c) => c.applications.map((a) => a.id))),
      user,
    );
  }

  /** One being made, for whoever may do this to every application of it. */
  private async opened(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    permission: string,
  ): Promise<{ stack: CloningStack; apps: ApplicationEntity[] }> {
    const { id, saved } = await this.stacks.get(user, projectId, stackId);
    const stack = saved ? await this.clones.find(id) : null;
    if (!stack) {
      if (!saved) throw stackNotFound();
      throw stackConflict(
        STACK_INSTANCE_BUSY_CODE,
        'This stack is not being made as a copy: there is nothing to try again or to give up.',
      );
    }
    const apps = await this.views.applicationsOf(stack);
    if (!apps.length) {
      await this.access.assertCanInProject(user, permission, {
        projectId,
        clusterId: stack.clusterId,
      });
    }
    for (const app of apps) await this.access.assertCan(user, permission, app);
    return { stack, apps };
  }
}
