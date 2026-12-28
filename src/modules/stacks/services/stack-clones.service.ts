import { randomUUID } from 'node:crypto';
import { HttpException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, Not } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { projectNamespace } from '../../applications/utils/k8s-namespace.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ceilingWithholds } from '../../auth/utils/credential-ceiling.util';
import { EndpointType } from '../../dns/enums/endpoint-type.enum';
import { AppEndpointReconciliationService } from '../../dns/services/app-endpoint-reconciliation.service';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { ClustersService } from '../../infrastructure/clusters/clusters.service';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { ProjectEntity } from '../../projects/entities/project.entity';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../../sandbox/entities/sandbox-tenant.entity';
import {
  CloneAddress,
  cloneAddressOf,
  withCloneAddress,
} from '../core/clone-address.core';
import type { CarriedKey } from '../core/copy-keys.core';
import type { CopyRemap } from '../core/copy-remap.core';
import type { CopiedStack } from '../core/copy-settle.core';
import {
  StackCloning,
  awaitsRealData,
  reachesOriginal,
} from '../core/stack-cloning.core';
import { InstanceNeed, NeedMember, needOf } from '../core/instance-room.core';
import { newInstanceCode } from '../core/stack-instance-names.core';
import { chooseVersions } from '../core/copy-versions.core';
import { withOriginals } from '../core/data-keys.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import type {
  DefinitionsAsk,
  Withheld,
} from '../data/definitions/definitions.core';
import { DefinitionsService } from '../data/definitions/definitions.service';
import { InstanceData, dataView, newData } from '../data/instance-data.core';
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
import {
  AskedKey,
  AskedRealData,
  realDataView,
} from '../data/real/real-data.core';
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
import { copyPlanDto, withCopied } from '../dto/stack-copy.dto';
import { answersOf, dependencyChoicesOf } from '../dto/stack-copy-request.dto';
import {
  StackEntity,
  type StackSharedDependency,
} from '../entities/stack.entity';
import { CloneQueue } from '../executor/clone-queue.service';
import { CopyRowsService } from '../executor/copy-rows.service';
import type { AttemptFacts } from '../executor/instance-attempts.service';
import { REHEARSED_CODE } from '../executor/stack-instances.service';
import {
  CloningStack,
  StackCloningRepository,
  realDataAsked,
} from '../repositories/stack-cloning.repository';
import {
  STACK_INSTANCE_BUSY_CODE,
  STACK_INSTANCE_CLUSTER_CODE,
  STACK_INSTANCE_DATA_UNCERTAIN_CODE,
  STACK_INSTANCE_GUEST_AREA_CODE,
  STACK_INSTANCE_NO_ROOM_CODE,
  STACK_INSTANCE_REAL_DATA_REMOVED_CODE,
  notBuilt,
  projectNotFound,
  stackConflict,
  stackNameTaken,
  stackNotFound,
} from '../stack-errors';
import { CloneAccessService } from './clone-access.service';
import { CopyImagesService } from './copy-images.service';
import { StackCopyService, assertPossible } from './stack-copy.service';
import { StackMembershipService } from './stack-membership.service';
import { StacksService } from './stacks.service';

type Room = StackClonePlanDto['room'];

interface Foreseen {
  snapshot: StackSnapshot;
  remap: CopyRemap;
  notes: string[];
  need: InstanceNeed;
  room: Room;
  /** By application of the original. */
  addresses: Map<string, CloneAddress>;
  /** By application of the original, the asker's connection to its repository. */
  connections: Map<string, string>;
  /** What it would be refused with, besides what `remap` says. */
  blocked: HttpException[];
}

/** A code that gives names somebody already has is changed for another. */
const CODES = 3;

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
    private readonly images: CopyImagesService,
    private readonly access: ApplicationAccessService,
    private readonly membership: StackMembershipService,
    private readonly rows: CopyRowsService,
    private readonly clones: StackCloningRepository,
    private readonly clusters: ClustersService,
    private readonly queue: CloneQueue,
    private readonly own: CloneAccessService,
    private readonly routes: AppEndpointReconciliationService,
    private readonly realData: RealDataCheckService,
    private readonly definitions: DefinitionsService,
  ) {}

  async plan(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: CloneStackDto,
  ): Promise<StackClonePlanDto> {
    const foreseen = await this.foresee(
      user,
      projectId,
      stackId,
      dto,
      () => REHEARSED_CODE,
    );
    return this.planned(foreseen);
  }

  /** The same, with the databases of the original: what is in them, what becomes of it, and why it cannot be copied. */
  async planWithData(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: PlanCloneWithDataDto,
  ): Promise<StackCloneWithDataPlanDto> {
    const ask = realDataAskOf(dto);
    const foreseen = await this.foresee(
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
    const plan = this.planned(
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

  private planned(
    { snapshot, remap, need, room, blocked, notes, addresses }: Foreseen,
    /** With the data of the original: why something else of it does not come along. */
    withheld?: ReadonlyMap<string, Withheld | null>,
  ): StackClonePlanDto {
    const plan = copyPlanDto(snapshot, remap, withheld);
    const { destination } = remap;
    return {
      ...plan,
      possible: plan.possible && !blocked.length,
      closedNetwork: false,
      projectId: destination.projectId,
      clusterId: destination.clusterId,
      reachesOriginal: destination.clusterId === snapshot.source.clusterId,
      need: {
        cpuMillicores: need.cpuMillicores,
        memoryMi: need.peakMemoryMi,
        storageMi: need.storageMi,
      },
      room,
      notes: [
        ...plan.notes,
        ...notes,
        ...aboutPlace(snapshot, remap, !!withheld),
        ...aboutAddresses(remap, addresses),
        `Every name ends with a code Flui chooses when the copy is made; ${REHEARSED_CODE} stands in for it here.`,
      ],
      blocked: blocked.map((error) => ({
        code: (error.getResponse() as { code: string }).code,
        message: error.message,
      })),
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
    const foreseen = await this.foresee(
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
    return this.shown(await this.clones.find(id), null);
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
    if (stack) return this.shown(stack, readable, user);
    const setUp = await this.setUpOf(user, id);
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

  /** Of a finished copy, how its brokers were set up: what stayed behind is left to a person. */
  private async setUpOf(
    user: AuthenticatedUser,
    stackId: string,
  ): Promise<StackCloneDto['steps']> {
    const { manager } = this.db;
    const stack = await manager.findOne(StackEntity, {
      where: { id: stackId, deletedAt: IsNull() },
    });
    const runs = stack?.copiedData?.setUp ?? [];
    if (!runs.length) return [];
    const apps = await manager.find(ApplicationEntity, {
      where: {
        id: In(runs.map((r) => r.component)),
        stackId,
        deletedAt: IsNull(),
      },
    });
    const data = {
      ...newData('restored'),
      runs: runs.filter((r) => apps.some((a) => a.id === r.component)),
    };
    return dataView(data, await this.logsFor(user, apps, data)).steps;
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
    const { state, realData, keysTaken = [] } = cloning;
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
      made: { applications: apps, carries: keysTaken },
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
      const { refused } = await this.roomFor(clusterId, needOf(missing));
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
    return this.shown(
      now ?? { ...stack, cloning: { ...stack.cloning, state: 'leaving' } },
      new Set(components.flatMap((c) => c.applications.map((a) => a.id))),
      user,
    );
  }

  private async foresee(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: CloneStackDto,
    newCode: () => string,
    dataKeys?: AskedKey[],
  ): Promise<Foreseen> {
    const source = await this.stacks.get(user, projectId, stackId);
    const place = {
      projectId: dto.projectId ?? projectId,
      clusterId: dto.clusterId ?? source.clusterId,
    };
    await this.access.assertCanInProject(
      user,
      IAM_PERMISSION.APP_CREATE,
      place,
    );
    const project = await this.db.manager.findOne(ProjectEntity, {
      where: { id: place.projectId },
    });
    if (!project) throw projectNotFound(place.projectId);
    const answers = withOriginals(answersOf(dto.answers), dataKeys);
    let found: { snapshot: StackSnapshot; remap: CopyRemap };
    for (let i = 0; i < CODES; i++) {
      found = await this.copies.foresee(user, projectId, stackId, {
        destination: {
          kind: 'clone',
          code: newCode(),
          namespace: projectNamespace(project.slug),
          ...place,
          dependencyChoices: dto.dependencyChoices,
        },
        versions: dto.versions?.map(({ component, from, ref }) => ({
          component,
          from,
          ref,
        })),
        answers,
        carries: originalsIn(dataKeys),
      });
      if (!found.remap.clashes.length) break;
    }
    const { snapshot, remap } = found;
    remap.refused.push(...unreviewed(remap));
    const own = await this.own.check(user.userId, snapshot);
    remap.refused.push(...own.refused);
    const elsewhere = remap.refused.length
      ? { refused: [], notes: [] }
      : await this.images.check(
          snapshot,
          remap,
          ownerUserIdFor(user.userId),
          true,
        );
    remap.refused.push(...elsewhere.refused);
    const need = needOf(
      snapshot.components.map(
        ({ configuration, pooler }) =>
          ({ ...(configuration as object), pooler }) as unknown as NeedMember,
      ),
    );
    const blocked = [
      ...(await this.nameTaken(place.projectId, dto.name)),
      ...(await this.guestArea(place.projectId)),
      ...remap.components
        .filter((c) => c.version && !c.version.image)
        .map(({ version, source: { label } }) => notBuilt(label, version)),
    ];
    const notReady = await this.notReady(place.clusterId);
    if (notReady) blocked.push(notReady);
    const { room, refused } = notReady
      ? { room: null, refused: null }
      : await this.roomFor(place.clusterId, need);
    if (refused) blocked.push(refused);
    return {
      snapshot,
      remap,
      notes: elsewhere.notes,
      need,
      room,
      blocked,
      addresses: await this.addressesOf(snapshot, place.clusterId),
      connections: own.connections,
    };
  }

  private async addressesOf(
    snapshot: StackSnapshot,
    clusterId: string,
  ): Promise<Map<string, CloneAddress>> {
    const cluster = await this.db.manager.findOne(ClusterEntity, {
      where: { id: clusterId },
    });
    const signIn =
      !!cluster &&
      !!(await this.routes.resolveGatewayForwardAuthAddress(
        { id: snapshot.source.stackId },
        cluster,
      ));
    return new Map(
      snapshot.components.map((c) => [
        c.applicationId,
        cloneAddressOf(c, signIn),
      ]),
    );
  }

  private async nameTaken(
    projectId: string,
    name: string,
  ): Promise<HttpException[]> {
    const taken = await this.membership.findByName(projectId, name);
    return taken ? [stackNameTaken(name)] : [];
  }

  /** A guest's area is one space with a quota of its own, and is emptied when the trial ends. */
  private async guestArea(projectId: string): Promise<HttpException[]> {
    const area = await this.db.manager.findOne(SandboxTenantEntity, {
      where: { projectId, state: Not(SandboxTenantState.EXPIRED) },
    });
    if (!area) return [];
    return [
      stackConflict(
        STACK_INSTANCE_GUEST_AREA_CODE,
        'A stack cannot be copied into a trial area.',
      ),
    ];
  }

  private async notReady(clusterId: string): Promise<HttpException | null> {
    const cluster = await this.db.manager.findOne(ClusterEntity, {
      where: { id: clusterId },
    });
    if (cluster?.status === ClusterStatus.READY) return null;
    return stackConflict(
      STACK_INSTANCE_CLUSTER_CODE,
      cluster
        ? `The cluster ${cluster.name} is not ready (${cluster.status}), so nothing new can be put on it.`
        : 'This cluster does not exist.',
    );
  }

  /** The question any install is asked. Nothing is held: who comes first gets the room. */
  private async roomFor(
    clusterId: string,
    need: InstanceNeed,
  ): Promise<{ room: Room; refused: HttpException | null }> {
    const check = await this.clusters
      .checkResourceAvailability(
        clusterId,
        need.cpuMillicores,
        need.peakMemoryMi,
        1,
      )
      .catch(() => null);
    if (!check) {
      return {
        room: null,
        refused: stackConflict(
          STACK_INSTANCE_CLUSTER_CODE,
          'The cluster does not answer, so Flui cannot tell whether there is room on it. Try again once it does.',
        ),
      };
    }
    if (check.canDeploy) {
      const grows = check.reason === 'autoscaling_pending';
      return { room: grows ? 'new_server' : 'now', refused: null };
    }
    const why =
      check.reasonMessage ??
      `Free now: ${check.available.cpu} of CPU and ${check.available.memory} of memory.`;
    return {
      room: 'none',
      refused: stackConflict(
        STACK_INSTANCE_NO_ROOM_CODE,
        `There is no room on this cluster for the copy: it needs about ${need.cpuMillicores}m of CPU and up to ${need.peakMemoryMi}Mi of memory. ${why}`,
      ),
    };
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
    const apps = await this.applicationsOf(stack);
    if (!apps.length) {
      await this.access.assertCanInProject(user, permission, {
        projectId,
        clusterId: stack.clusterId,
      });
    }
    for (const app of apps) await this.access.assertCan(user, permission, app);
    return { stack, apps };
  }

  private applicationsOf({
    id,
    cloning,
  }: CloningStack): Promise<ApplicationEntity[]> {
    return this.db.manager.find(ApplicationEntity, {
      where: {
        id: In(cloning.applicationIds),
        stackId: id,
        deletedAt: IsNull(),
      },
    });
  }

  /** What a step printed is data of its application, as its logs are. */
  private async logsFor(
    user: AuthenticatedUser | undefined,
    apps: ApplicationEntity[],
    data: InstanceData | null,
  ): Promise<Set<string>> {
    const readable = new Set<string>();
    if (!user || !data || ceilingWithholds(user, IAM_PERMISSION.DATA_ACCESS)) {
      return readable;
    }
    for (const app of apps) {
      if (!data.runs.some((r) => r.component === app.id)) continue;
      if (await this.access.can(user, IAM_PERMISSION.DATA_ACCESS, app)) {
        readable.add(app.id);
      }
    }
    return readable;
  }

  /** `readable` null: everything, for whoever has just made it. */
  private async shown(
    stack: CloningStack,
    readable: ReadonlySet<string> | null,
    user?: AuthenticatedUser,
  ): Promise<StackCloneDto> {
    const { cloning } = stack;
    const { realData, data = null } = cloning;
    const [apps, operation] = await Promise.all([
      this.applicationsOf(stack),
      this.db.manager.findOne(InfrastructureOperationEntity, {
        where: { id: cloning.operationId },
      }),
    ]);
    const facts = (operation?.metadata ?? {}) as Partial<AttemptFacts>;
    const making = cloning.state === 'making';
    return {
      stackId: stack.id,
      projectId: stack.projectId,
      clusterId: stack.clusterId,
      name: stack.name,
      state: cloning.state,
      copyOf: cloning.from.name,
      reachesOriginal: reachesOriginal(cloning, stack.clusterId),
      operationId: cloning.operationId,
      progress: operation?.progress ?? 0,
      waitingFor: (making && facts.waitingFor) || [],
      trouble: (making && facts.trouble) || null,
      error: cloning.error ?? null,
      realData: realDataView(
        realData,
        data,
        (id) => apps.find((a) => a.id === id)?.componentName ?? 'database',
      ),
      steps: dataView(data, await this.logsFor(user, apps, data)).steps,
      copiesDataAgain:
        ['failed', 'needs_check'].includes(cloning.state) &&
        awaitsRealData(cloning),
      components: apps
        .filter((a) => !readable || readable.has(a.id))
        .map((a) => ({
          applicationId: a.id,
          name: a.componentName,
          status: a.status,
        })),
    };
  }
}

/** The keys of the original it is given. */
const originalsIn = (asked: AskedKey[] = []): CarriedKey[] =>
  asked
    .filter((k) => k.use === 'original')
    .map(({ component, variable }) => ({ component, variable }));

const targetOf = (
  { snapshot, remap }: Foreseen,
  { dependencyChoices }: CloneStackDto,
): RealDataTarget => ({
  snapshot,
  versions: remap.components.flatMap((c) => c.version ?? []),
  projectId: remap.destination.projectId,
  clusterId: remap.destination.clusterId,
  dependencyChoices,
  permanent: true,
});

/** Its space is that of the project's own applications, with nothing to keep unreviewed code in. */
const unreviewed = ({ components }: CopyRemap) =>
  components
    .filter((c) => c.version?.from === 'pull_request')
    .map(({ source }) => ({
      component: source.label,
      field: null,
      reason:
        'A permanent copy does not run the code of a pull request. Merge it first, or try it in a temporary instance.',
    }));

function sharedBy(
  snapshot: StackSnapshot,
  { shared }: CopyRemap,
): StackSharedDependency[] {
  return shared.map(({ name, application, address }) => ({
    name,
    ...(application ? { applicationId: application.id } : { address }),
    onCopy: snapshot.shared.find((d) => d.name === name).onCopy,
  }));
}

async function record(
  manager: EntityManager,
  { id, name, clusterId }: { id: string; name: string; clusterId: string },
  { attempt, requestedBy }: Pick<StackCloning, 'attempt' | 'requestedBy'>,
): Promise<string> {
  const operationId = randomUUID();
  const facts: AttemptFacts = { generation: attempt, clusterId };
  await manager.save(InfrastructureOperationEntity, [
    {
      id: operationId,
      operationType: OperationType.CLONE_STACK,
      status: OperationStatus.IN_PROGRESS,
      resourceType: 'stack',
      resourceId: id,
      resourceName: name,
      userId: requestedBy ?? undefined,
      startedAt: new Date(),
      progress: 0,
      metadata: facts as never,
    },
  ]);
  return operationId;
}

function aboutPlace(
  snapshot: StackSnapshot,
  { destination, components, afterAddress }: CopyRemap,
  withData: boolean,
): string[] {
  const { source } = snapshot;
  const notes: string[] = [];
  if (destination.clusterId === source.clusterId) {
    notes.push(
      destination.projectId === source.projectId
        ? 'The copy is in the same project as the original, and nothing separates their networks: each can reach the other. Whoever can change the applications of the project can change both.'
        : 'The copy is in another project of the same cluster. Projects do not have separate networks, so the copy and the original can still reach each other.',
    );
  }
  if (components.some(isBuiltFromGit)) {
    notes.push(
      withData
        ? 'The steps under `init` of flui.yaml are run once, before any application of the copy starts: those on `empty`, sample data included, where the data they work on starts empty, and those on `restored` everywhere else. A later release of the copy runs none.'
        : 'The steps under `init` of flui.yaml are not run in a permanent copy: it starts without the migrations and the sample data they would make, unless its applications do that themselves.',
    );
  }
  if (afterAddress.length) {
    notes.push(
      `These hold a public address of the original and stay empty until you fill them in with the new one: ${afterAddress.map((v) => `${v.variable} of "${v.component}"`).join(', ')}.`,
    );
  }
  return notes;
}

/** What each component answers on in the copy, where that is not what a reader would expect. */
function aboutAddresses(
  { components }: CopyRemap,
  addresses: Map<string, CloneAddress>,
): string[] {
  const of = (...kinds: CloneAddress['kind'][]) =>
    components.flatMap((c) => {
      const address = addresses.get(c.source.applicationId);
      return kinds.includes(address.kind) ? [{ component: c, address }] : [];
    });
  const listed = (found: ReturnType<typeof of>) =>
    named(found.map((f) => f.component));
  const notes: string[] = [];
  const fresh = of('new');
  const ruled = fresh.filter(
    ({ address }) => address.kind === 'new' && address.rules,
  );
  const catalog = of('catalog');
  const none = of('none').filter((f) =>
    f.component.source.addresses.some((a) => a.type !== EndpointType.INTERNAL),
  );
  if (fresh.length) {
    notes.push(
      `Reachable from the internet in the copy too, at a new address given with the first release: ${listed(fresh)}.`,
    );
  }
  if (ruled.length) {
    notes.push(
      `The new address has the access rules of the original from the first moment: ${listed(ruled)}.`,
    );
  }
  for (const { component, address } of of('closed')) {
    if (address.kind !== 'closed') continue;
    notes.push(
      `"${component.source.label}" starts reachable only from inside the cluster, because ${address.why}. Make it public once the copy runs, with the rules you want.`,
    );
  }
  if (catalog.length) {
    notes.push(
      `Applications from the catalog have no public address in a copy until you add one: ${listed(catalog)}.`,
    );
  }
  if (none.length) {
    notes.push(
      `Reachable at a public address in the original, and at none in the copy until you give it one: ${listed(none)}.`,
    );
  }
  return notes;
}

/** Of whoever asked for it: built through their own connection, and never open where the original is not. */
function ownedCopy(
  { components, ...copied }: CopiedStack,
  addresses: Map<string, CloneAddress>,
  connections: Map<string, string>,
): CopiedStack {
  return {
    ...copied,
    components: components.map((c) => {
      const application = withCloneAddress(
        c.application,
        addresses.get(c.sourceApplicationId),
      );
      const repositoryId = connections.get(c.sourceApplicationId);
      return {
        ...c,
        application: repositoryId
          ? ({
              ...application,
              sourceConfig: { ...application.sourceConfig, repositoryId },
            } as ApplicationEntity)
          : application,
      };
    }),
  };
}

const isBuiltFromGit = ({ source }: CopyRemap['components'][number]) =>
  (source.configuration as { sourceConfig?: { type?: string } }).sourceConfig
    ?.type === ApplicationSourceType.GIT_BUILD;

const named = (components: CopyRemap['components']) =>
  components.map((c) => `"${c.source.label}"`).join(', ');

const busy = (state: 'making' | 'leaving') =>
  stackConflict(
    STACK_INSTANCE_BUSY_CODE,
    state === 'making'
      ? 'This copy is being made already.'
      : 'This copy was given up and is being removed.',
  );
