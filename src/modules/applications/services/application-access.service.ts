import {
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, IsNull, Not, Repository } from 'typeorm';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../../iam/interfaces/policy-engine.interface';
import {
  IamPrincipal,
  PrincipalAccess,
  ResourceAttributes,
  principalFromUser,
} from '../../iam/interfaces/iam.types';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { AppTabKey, tabsForPermissions } from '../../iam/constants/iam-tabs';
import { isShowcase } from '../../iam/constants/iam-showcase';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import {
  applicationAccessWithheld,
  applicationCeilingRefusal,
  ceilingRefusal,
  ceilingWithholds,
  creationCeilingRefusal,
  hasApplicationLimits,
  instanceCeilingRefusal,
  instanceCeilingWithholds,
} from '../../auth/utils/credential-ceiling.util';
import { isPlatformOwned } from '../constants/app-provenance';
import { ApplicationCategory } from '../enums/application-category.enum';
import { ownerUserIdFor } from '../utils/application-owner.util';
import { ApplicationEntity } from '../entities/application.entity';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { StackInstanceState } from '../../stacks/core/stack-instance-state.core';
import { StackEntity } from '../../stacks/entities/stack.entity';
import { StackInstanceEntity } from '../../stacks/entities/stack-instance.entity';
import {
  holdsOrAwaitsPeople,
  isOnlyForFlui,
} from '../../stacks/core/real-data-held.core';
import {
  KEY_KEPT_FROM_ORIGINAL,
  instanceAsleep,
  cloneDataNotReady,
  instanceDataNotReady,
} from '../../stacks/stack-errors';
import {
  SANDBOX_SLOT_GATE,
  SandboxSlotGate,
} from '../../sandbox/gate/sandbox-slot-gate';
import { assertMayStart } from '../../stacks/release-hold';

export { SANDBOX_CLUSTER_FORBIDDEN_CODE } from '../../sandbox/gate/sandbox-slot-gate';

/** What one caller may do with one application, as told to the interface. */
export interface AppAccessSummary {
  /** Tabs the permissions allow. The client intersects this with the app's shape. */
  tabs: AppTabKey[];
  readOnly: boolean;
  showcase: boolean;
  /** False when the caller may see the application but not its data. */
  dataAccess: boolean;
}

/** The project something is in, or would be, and the temporary instance when it is in one. */
export interface ProjectTarget {
  projectId: string;
  clusterId?: string;
  instance?: { requestedBy?: string | null };
}

/** What a key limited to temporary instances does even where data of the original is. */
const LEFT_TO_A_KEY = new Set<string>([
  IAM_PERMISSION.APP_READ,
  IAM_PERMISSION.APP_DELETE,
]);

const INSTANCE_ACTS = {
  read: IAM_PERMISSION.APP_READ,
  create: IAM_PERMISSION.APP_CREATE,
  update: IAM_PERMISSION.APP_DEPLOY,
  extend: IAM_PERMISSION.APP_DEPLOY,
  delete: IAM_PERMISSION.APP_DELETE,
} as const;

export type InstanceAct = keyof typeof INSTANCE_ACTS;

/** What says who may act on an instance; the row of one is enough. */
export interface InstanceTarget {
  projectId?: string | null;
  clusterId: string;
  requestedBy?: string | null;
}

/** What an application is part of that may hold data of an original. `state` is of a temporary instance only. */
type HoldsCopy = Pick<StackInstanceEntity, 'state' | 'data' | 'realData'>;

const copyIn = (cloning: StackEntity['cloning']): HoldsCopy | null => {
  const { data = null, realData = null } = cloning ?? {};
  return realData && { state: null, data, realData };
};

const notReady = ({ state }: HoldsCopy) =>
  state ? instanceDataNotReady() : cloneDataNotReady();

interface EnvCarrier {
  env?: Array<{
    name: string;
    value: string;
    secret?: boolean;
    pending?: boolean;
    withheld?: boolean;
  }>;
  sourceConfig?: Record<string, unknown>;
  userId?: string | null;
  ownerRef?: string | null;
  k8sNamespace?: string | null;
  clusterId?: string | null;
}

/** What a showcase card promises not to tell: who owns it and where it runs. */
const SHOWCASE_WITHHELD = [
  'userId',
  'ownerRef',
  'k8sNamespace',
  'clusterId',
] as const;

/**
 * What a source says about itself without saying what it carries: which kind
 * it is, where it comes from and which revision. The screens that show an
 * application without its data read these and nothing else — the origin
 * column, the deploy branch, the rebuild form.
 */
const SOURCE_SHAPE_KEYS = [
  'type',
  'repositoryId',
  'branch',
  'gitUrl',
  'commitSha',
  'framework',
  'buildMode',
  'subPath',
  'imageRef',
  'pullPolicy',
  'repoUrl',
  'chartName',
  'chartVersion',
] as const;

function withoutUserinfo(url: unknown): unknown {
  if (typeof url !== 'string') return url;
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return url.replace(/\/\/[^/@]*@/, '//');
  }
}

function sourceShapeOf(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const shape: Record<string, unknown> = {};
  for (const key of SOURCE_SHAPE_KEYS) {
    if (config[key] !== undefined) shape[key] = config[key];
  }
  for (const key of ['gitUrl', 'repoUrl'] as const) {
    if (shape[key] !== undefined) shape[key] = withoutUserinfo(shape[key]);
  }
  return { ...shape, withheld: true };
}

/**
 * Someone who may see an application but not its data gets the names of its
 * variables and none of their values, and the shape of its source without the
 * build arguments, registry credentials, chart values or manifests it holds.
 */
export function withholdDataFrom<T extends EnvCarrier>(
  dto: T,
  summary: { dataAccess?: boolean; showcase?: boolean } | undefined,
): T {
  if (summary?.dataAccess !== false) return dto;
  const placement = summary.showcase
    ? Object.fromEntries(
        SHOWCASE_WITHHELD.filter((key) => key in dto).map((key) => [key, null]),
      )
    : {};
  return {
    ...dto,
    ...placement,
    ...(dto.env && {
      env: dto.env.map(({ name, secret }) => ({
        name,
        value: '',
        secret,
        withheld: true,
      })),
    }),
    ...(dto.sourceConfig && {
      sourceConfig: sourceShapeOf(dto.sourceConfig),
    }),
  };
}

/**
 * Resource-aware authorization for applications. Maps an ApplicationEntity to the
 * {@link ResourceAttributes} the PolicyEngine reasons over (the project is matched
 * by its slug, not its id), then either filters a list down to what the caller may
 * read or asserts a single-app action. Admins short-circuit to allow-all.
 */
@Injectable()
export class ApplicationAccessService {
  constructor(
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
    @InjectRepository(ProjectEntity)
    private readonly projects: Repository<ProjectEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @Inject(SANDBOX_SLOT_GATE)
    private readonly slotGate: SandboxSlotGate,
  ) {}

  principalFrom(user: AuthenticatedUser): IamPrincipal {
    return principalFromUser(user);
  }

  /** Keep only the apps the caller may read. One access resolution, in-memory filter. */
  filterReadable(
    user: AuthenticatedUser,
    apps: ApplicationEntity[],
  ): Promise<ApplicationEntity[]> {
    return this.filterHolding(user, apps, [IAM_PERMISSION.APP_READ]);
  }

  /** Keep only the apps whose data the caller may read: what they wrote, not only that they are there. */
  async filterDataReadable(
    user: AuthenticatedUser,
    apps: ApplicationEntity[],
  ): Promise<ApplicationEntity[]> {
    const needs = [IAM_PERMISSION.APP_READ, IAM_PERMISSION.DATA_ACCESS];
    if (needs.some((p) => ceilingWithholds(user, p))) return [];
    return this.filterHolding(user, apps, needs);
  }

  private async filterHolding(
    user: AuthenticatedUser,
    apps: ApplicationEntity[],
    needs: readonly string[],
  ): Promise<ApplicationEntity[]> {
    if (apps.length === 0) return apps;

    // The credential ceiling first, and — like `AppAccessGuard` — before the
    // `isAdmin` bypass below: a key scoped to specific applications or
    // projects must not enumerate the rest of the instance just because it
    // was minted by an administrator. `AppAccessGuard` only ever sees one
    // application at a time and cannot enforce this on its own; a list route
    // reaches every row through this method instead, so the ceiling has to
    // live here too or a scoped key would be blocked from *acting* on an app
    // it was never granted while still *seeing* it appear in every list.
    const withinCeiling = apps.filter(
      (a) => !applicationAccessWithheld(user, a.id, a.projectId ?? null),
    );
    if (withinCeiling.length === 0) return withinCeiling;

    const access = await this.policy.resolveAccess(this.principalFrom(user));
    if (access.isAdmin) return withinCeiling;
    const { projectSlugById, clusterById } = await this.lookups(withinCeiling);
    return withinCeiling.filter((a) => {
      const resource = this.toResource(
        a,
        a.projectId ? projectSlugById.get(a.projectId) : undefined,
        clusterById.get(a.clusterId),
      );
      return needs.every((p) => this.policy.can(access, p, resource));
    });
  }

  /**
   * What the caller may do with each of these apps, keyed by app id.
   *
   * Computed alongside the list rather than asked for per app: the dashboard
   * needs it for every row it draws, and one resolution answers for all of them.
   * Nothing here authorises anything — the routes behind each tab are guarded
   * independently. This exists so the interface can stop offering doors that are
   * locked, which is a courtesy, not a control.
   */
  async summarise(
    user: AuthenticatedUser,
    apps: ApplicationEntity[],
  ): Promise<Map<string, AppAccessSummary>> {
    const summaries = new Map<string, AppAccessSummary>();
    if (apps.length === 0) return summaries;

    const access = await this.policy.resolveAccess(this.principalFrom(user));
    const { projectSlugById, clusterById } = await this.lookups(apps);

    for (const app of apps) {
      const resource = this.toResource(
        app,
        app.projectId ? projectSlugById.get(app.projectId) : undefined,
        clusterById.get(app.clusterId),
      );
      const permissions = new Set(
        [...this.policy.permissionsOn(access, resource)].filter(
          (p) => !instanceCeilingWithholds(user, p, app),
        ),
      );
      summaries.set(app.id, {
        tabs: tabsForPermissions(permissions, {
          showcase: isShowcase(app.tags),
        }),
        readOnly: !permissions.has(IAM_PERMISSION.APP_WRITE),
        showcase: isShowcase(app.tags),
        dataAccess: permissions.has(IAM_PERMISSION.DATA_ACCESS),
      });
    }
    return summaries;
  }

  /**
   * May this caller decide who *sees* an application?
   *
   * Not a question about one application, which is why it takes no resource:
   * the `showcase` tag is what SHOWCASE_GRANT selects on, so setting it puts the
   * application in front of everyone on the instance. It is the same right the
   * two showcase routes ask for — asked here so that `PATCH :id { tags }` is not
   * their back door.
   */
  mayPublishShowcase(user: AuthenticatedUser | undefined): Promise<boolean> {
    if (!user || user.temporaryInstancesOnly) return Promise.resolve(false);
    return this.policy.check(
      this.principalFrom(user),
      IAM_PERMISSION.SHOWCASE_PUBLISH,
    );
  }

  /** Whether the caller is a demo guest, without asking any permission of them. */
  async isSandboxGuest(user: AuthenticatedUser | undefined): Promise<boolean> {
    if (!user) return false;
    const access = await this.policy.resolveAccess(this.principalFrom(user));
    return access.isSandbox === true && !access.isAdmin;
  }

  /** True if the caller, and the limits of the key they use, reach this app. */
  async can(
    user: AuthenticatedUser,
    action: string,
    app: ApplicationEntity,
  ): Promise<boolean> {
    if (applicationAccessWithheld(user, app.id, app.projectId ?? null)) {
      return false;
    }
    if (instanceCeilingWithholds(user, action, app)) return false;
    if (await this.keepsKeyAway(user, action, app.id)) return false;
    const access = await this.policy.resolveAccess(this.principalFrom(user));
    if (access.isAdmin) return true;
    return this.policy.can(access, action, await this.resourceFor(app));
  }

  /** The same question about everything in a project, whoever made it: a permission on one's own things is not enough. */
  async canInWholeProject(
    user: AuthenticatedUser,
    action: string,
    projectId: string,
  ): Promise<boolean> {
    if (
      ceilingWithholds(user, action) ||
      applicationAccessWithheld(user, '', projectId) ||
      instanceCeilingWithholds(user, action)
    ) {
      return false;
    }
    const project = await this.projects.findOne({
      where: { id: projectId },
      select: { id: true, slug: true },
    });
    if (!project) return false;
    const access = await this.policy.resolveAccess(this.principalFrom(user));
    return (
      access.isAdmin ||
      this.policy.can(access, action, { project: project.slug })
    );
  }

  /** Throw 403 unless the caller may perform `action` on this app. */
  async assertCan(
    user: AuthenticatedUser,
    action: string,
    app: ApplicationEntity,
  ): Promise<void> {
    if (applicationAccessWithheld(user, app.id, app.projectId ?? null)) {
      throw new ForbiddenException(applicationCeilingRefusal(app.slug));
    }
    if (instanceCeilingWithholds(user, action, app)) {
      throw new ForbiddenException(instanceCeilingRefusal(app.slug));
    }
    await this.assertKeyMay(user, action, app.id);
    if (!(await this.can(user, action, app))) {
      throw new ForbiddenException(
        `Not allowed to ${action} on application '${app.slug}'`,
      );
    }
  }

  /**
   * A deploy that replaces what an existing application runs. The limits of the
   * key are asked here because the route names no application, so
   * `AppAccessGuard` never saw one.
   */
  async assertCanRedeploy(
    user: AuthenticatedUser,
    app: ApplicationEntity,
  ): Promise<void> {
    if (ceilingWithholds(user, IAM_PERMISSION.APP_DEPLOY)) {
      throw new ForbiddenException(
        ceilingRefusal(IAM_PERMISSION.APP_DEPLOY, user),
      );
    }
    await this.assertCan(user, IAM_PERMISSION.APP_DEPLOY, app);
    await this.assertMayStart(app);
  }

  /** Throw 409 while the data of a copy it is part of is not ready. */
  assertMayStart(app: ApplicationEntity): Promise<void> {
    return assertMayStart(this.projects.manager, app);
  }

  /**
   * Moving an application builds a copy of it on another cluster, in the same
   * project. It asks for the permission to migrate on both sides and not for
   * the one to create, which the keys made for migrations do not carry.
   */
  async assertCanMigrate(
    user: AuthenticatedUser,
    app: ApplicationEntity,
    targetClusterId: string,
  ): Promise<void> {
    await this.assertCan(user, IAM_PERMISSION.MIGRATION_EXECUTE, app);
    const access = await this.policy.resolveAccess(this.principalFrom(user));
    if (access.isAdmin) return;
    const cluster = await this.clusters.findOne({
      where: { id: targetClusterId },
    });
    const resource = {
      ...(await this.resourceFor(app)),
      clusterId: targetClusterId,
      clusterName: cluster?.name,
      provider: cluster?.provider,
    };
    if (!this.policy.can(access, IAM_PERMISSION.MIGRATION_EXECUTE, resource)) {
      throw new ForbiddenException(
        `Not allowed to move application '${app.slug}' to the destination cluster`,
      );
    }
  }

  /**
   * Whether the key itself reaches the project a new application would land in:
   * the one named, or the caller's personal one. Nothing is asked of a
   * credential without limits.
   */
  async assertKeyReachesProject(
    user: AuthenticatedUser,
    projectId: string | undefined,
  ): Promise<void> {
    if (!hasApplicationLimits(user)) return;
    const landing = projectId ?? (await this.personalProjectId(user.userId));
    if (applicationAccessWithheld(user, '', landing)) {
      throw new ForbiddenException(creationCeilingRefusal());
    }
  }

  private async personalProjectId(principalId: string): Promise<string | null> {
    const ownerUserId = ownerUserIdFor(principalId);
    if (!ownerUserId) return null;
    const project = await this.projects.findOne({
      where: { ownerUserId },
      select: { id: true },
    });
    return project?.id ?? null;
  }

  /**
   * Create-time authority: a scoped grant only authorises creation its selector
   * reaches, so a project-scoped grant can't make a project-less app. Admins pass.
   * The app being created has no row yet, so its owner is the caller — which is
   * what makes an `owner` grant self-sufficient: it authorises the creation and
   * then covers the result.
   *
   * Returns the resolved access so the caller can apply sandbox-specific
   * handling (node-placement fields) without a second resolution.
   */
  async assertCanCreate(
    user: AuthenticatedUser | undefined,
    target: {
      clusterId?: string;
      category?: string;
      kind?: string;
      slug?: string;
      projectSlug?: string;
      projectId?: string;
      tags?: string[];
      /** False when the call only asks about a cluster or builds: no project receives anything. */
      placesApplication?: boolean;
      /** True when a temporary instance receives the application. */
      inInstance?: boolean;
    },
  ): Promise<PrincipalAccess> {
    if (!user) throw new ForbiddenException('Unauthenticated');
    if (user.temporaryInstancesOnly && !target.inInstance) {
      throw new ForbiddenException(instanceCeilingRefusal());
    }
    const access = await this.policy.resolveAccess(this.principalFrom(user));
    if (target.placesApplication !== false) {
      await this.assertKeyReachesProject(
        user,
        access.isSandbox ? undefined : target.projectId,
      );
    }
    if (access.isAdmin) return access;

    // A guest's owner-grant carries no cluster constraint, and the fence's
    // `:clusterId` pattern matches any id: without this pin a guest names any
    // cluster on the instance as its target.
    if (access.isSandbox) {
      await this.slotGate.assertCanCreate(
        user.userId,
        target.clusterId,
        user.email,
        access.isVisitor === true,
      );
    }

    const cluster = target.clusterId
      ? await this.clusters.findOne({ where: { id: target.clusterId } })
      : undefined;
    // A guest always lands in their own area; the project they name is
    // stripped after this check, so it must not decide it either.
    const projectSlug =
      target.projectSlug ??
      (access.isSandbox
        ? undefined
        : await this.projectSlugOf(target.projectId));
    const resource: ResourceAttributes = {
      slug: target.slug ?? '',
      type: (target.category as 'system' | 'user') ?? 'user',
      kind: target.kind,
      clusterId: target.clusterId,
      clusterName: cluster?.name,
      provider: cluster?.provider,
      project: projectSlug,
      tags: target.tags ?? [],
      owner: user.userId,
    };
    if (!this.policy.can(access, IAM_PERMISSION.APP_CREATE, resource)) {
      throw new ForbiddenException(
        'Not allowed to create applications in this scope',
      );
    }
    return access;
  }

  /** Creating into a project is judged against that project's grants. */
  private async projectSlugOf(
    projectId: string | undefined,
  ): Promise<string | undefined> {
    if (!projectId) return undefined;
    const project = await this.projects.findOne({
      where: { id: projectId },
      select: { id: true, slug: true },
    });
    if (!project) throw new NotFoundException(`Project ${projectId} not found`);
    return project.slug;
  }

  /**
   * May this caller do `action` in this project, and not merely somewhere?
   *
   * The permission guard asks the second question, because a route naming a
   * project gives it nothing to resolve. The key's own limits come before
   * `isAdmin`: a key limited to other projects, or to single applications,
   * does not reach a whole project whoever it was made by. A grant tied to a
   * cluster counts only when the cluster is named. `instance.requestedBy`
   * counts that person as an owner too, for a permission held on one's own
   * things.
   */
  async canInProject(
    user: AuthenticatedUser | undefined,
    action: string,
    target: ProjectTarget,
  ): Promise<boolean> {
    if (!user || ceilingWithholds(user, action)) return false;
    if (applicationAccessWithheld(user, '', target.projectId)) return false;
    if (!target.instance && instanceCeilingWithholds(user, action)) {
      return false;
    }
    const access = await this.policy.resolveAccess(this.principalFrom(user));
    if (access.isAdmin) return true;
    const project = await this.projects.findOne({
      where: { id: target.projectId },
      select: { id: true, slug: true, ownerUserId: true },
    });
    if (!project) return false;
    const cluster = target.clusterId
      ? await this.clusters.findOne({ where: { id: target.clusterId } })
      : null;
    const owners = [project.ownerUserId];
    if (target.instance?.requestedBy) owners.push(target.instance.requestedBy);
    return owners.some((owner) =>
      this.policy.can(access, action, {
        type: 'user',
        clusterId: target.clusterId,
        clusterName: cluster?.name,
        provider: cluster?.provider,
        project: project.slug,
        tags: [],
        owner,
      }),
    );
  }

  /** Throw 403 unless the caller may perform `action` in this project. */
  async assertCanInProject(
    user: AuthenticatedUser | undefined,
    action: string,
    target: ProjectTarget,
  ): Promise<void> {
    if (await this.canInProject(user, action, target)) return;
    if (user && ceilingWithholds(user, action)) {
      throw new ForbiddenException(ceilingRefusal(action, user));
    }
    if (user && applicationAccessWithheld(user, '', target.projectId)) {
      throw new ForbiddenException(
        applicationCeilingRefusal(`project ${target.projectId}`),
      );
    }
    if (user && !target.instance && instanceCeilingWithholds(user, action)) {
      throw new ForbiddenException(instanceCeilingRefusal());
    }
    throw new ForbiddenException(`Not allowed to ${action} in this project`);
  }

  /**
   * Throw 409 when it is part of a temporary instance that sleeps, where nothing
   * runs until it is woken, or whose copy of real data only Flui may touch now.
   */
  async assertAwake(applicationId: string): Promise<void> {
    const instance = await this.instanceOf(applicationId);
    if (instance?.state === StackInstanceState.ASLEEP) throw instanceAsleep();
    if (isOnlyForFlui(instance?.data)) throw notReady(instance);
  }

  /**
   * What the applications of a temporary instance hold, read through a console,
   * a log or a value. Real data nobody prepared yet is read by nobody, and a key
   * limited to temporary instances never reads any that may have people in it.
   */
  async assertDataOpen(
    user: AuthenticatedUser | undefined,
    applicationId: string,
  ): Promise<void> {
    const copy = await this.instanceOf(applicationId);
    if (isOnlyForFlui(copy?.data)) throw notReady(copy);
    await this.assertKeyMay(user, IAM_PERMISSION.DATA_ACCESS, applicationId);
  }

  /**
   * Throw 403 when the key is limited to temporary instances and this one holds,
   * or is about to hold, something of the original as it is there. Such a key may
   * still read how its applications are, and take them away.
   */
  async assertKeyMay(
    user: AuthenticatedUser | undefined,
    action: string,
    applicationId: string,
  ): Promise<void> {
    if (await this.keepsKeyAway(user, action, applicationId)) {
      throw new ForbiddenException(KEY_KEPT_FROM_ORIGINAL);
    }
  }

  /** What it may hold of the original, for whoever sends its data without being asked. */
  async originalIn(
    applicationId: string,
  ): Promise<{ onlyForFlui: boolean; keepsKeysAway: boolean }> {
    const instance = await this.instanceOf(applicationId);
    return {
      onlyForFlui: isOnlyForFlui(instance?.data),
      keepsKeysAway: holdsOrAwaitsPeople(instance?.realData, instance?.data),
    };
  }

  private async keepsKeyAway(
    user: AuthenticatedUser | undefined,
    action: string,
    applicationId: string,
  ): Promise<boolean> {
    if (!user?.temporaryInstancesOnly) return false;
    if (LEFT_TO_A_KEY.has(action)) return false;
    return (await this.originalIn(applicationId)).keepsKeysAway;
  }

  /** Null when all it wrote may be shown. Before this, its log may quote data as it is in the original. */
  async linesFrom(applicationId: string): Promise<Date | null> {
    const kept = await this.projects.manager.findOne(ApplicationEntity, {
      where: { id: applicationId },
      select: { id: true, linesFrom: true },
    });
    if (kept?.linesFrom) return kept.linesFrom;
    const from = (await this.instanceOf(applicationId))?.data?.linesFrom;
    return from ? new Date(from) : null;
  }

  /**
   * `assertDataOpen` and `linesFrom` for a list: the applications whose lines
   * this caller may be shown, each with the moment they may be shown from.
   */
  async openLines(
    user: AuthenticatedUser,
    apps: ApplicationEntity[],
  ): Promise<{ app: ApplicationEntity; from: Date | null }[]> {
    const copies = await this.copiesOf(apps);
    return apps.flatMap((app) => {
      const copy = copies.get(app.stackInstanceId ?? app.stackId ?? '');
      if (isOnlyForFlui(copy?.data)) return [];
      if (instanceCeilingWithholds(user, IAM_PERMISSION.DATA_ACCESS, app)) {
        return [];
      }
      if (
        user.temporaryInstancesOnly &&
        holdsOrAwaitsPeople(copy?.realData, copy?.data)
      ) {
        return [];
      }
      const from = app.linesFrom ?? copy?.data?.linesFrom;
      return [{ app, from: from ? new Date(from) : null }];
    });
  }

  /** By instance, or by stack while one is made into it. */
  private async copiesOf(
    apps: readonly ApplicationEntity[],
  ): Promise<Map<string, HoldsCopy>> {
    const { manager } = this.projects;
    const ids = (of: (app: ApplicationEntity) => string | null | undefined) => [
      ...new Set(apps.flatMap((app) => of(app) ?? [])),
    ];
    const instances = ids((app) => app.stackInstanceId);
    const stacks = ids((app) => (app.stackInstanceId ? null : app.stackId));
    const [inInstances, cloned] = await Promise.all([
      instances.length
        ? manager.find(StackInstanceEntity, {
            where: { id: In(instances) },
            select: {
              id: true,
              state: true,
              data: true as never,
              realData: true as never,
            },
          })
        : [],
      stacks.length
        ? manager.find(StackEntity, {
            where: { id: In(stacks), cloning: Not(IsNull()) },
            select: { id: true, cloning: true as never },
          })
        : [],
    ]);
    return new Map([
      ...inInstances.map((one): [string, HoldsCopy] => [one.id, one]),
      ...cloned.flatMap(({ id, cloning }): [string, HoldsCopy][] => {
        const copy = copyIn(cloning);
        return copy ? [[id, copy]] : [];
      }),
    ]);
  }

  /** The temporary instance it is in, or the permanent copy that is being made of it. */
  private async instanceOf(applicationId: string): Promise<HoldsCopy | null> {
    const { manager } = this.projects;
    const app = await manager.findOne(ApplicationEntity, {
      where: { id: applicationId },
      select: { id: true, stackInstanceId: true, stackId: true },
    });
    if (!app?.stackInstanceId) return this.cloneOf(app?.stackId, manager);
    return manager.findOne(StackInstanceEntity, {
      where: { id: app.stackInstanceId },
      select: {
        id: true,
        state: true,
        data: true as never,
        realData: true as never,
      },
    });
  }

  private async cloneOf(
    stackId: string | null | undefined,
    manager: EntityManager,
  ): Promise<HoldsCopy | null> {
    if (!stackId) return null;
    const stack = await manager.findOne(StackEntity, {
      where: { id: stackId, cloning: Not(IsNull()) },
      select: { id: true, cloning: true as never },
    });
    return copyIn(stack?.cloning);
  }

  /** May this caller do `act` with a temporary instance, or make one where `target` says? */
  async canOnInstance(
    user: AuthenticatedUser | undefined,
    act: InstanceAct,
    target: InstanceTarget,
  ): Promise<boolean> {
    if (!target.projectId) return false;
    return this.canInProject(user, INSTANCE_ACTS[act], instanceIn(act, target));
  }

  /** Throw 403 unless {@link canOnInstance}. */
  async assertCanOnInstance(
    user: AuthenticatedUser | undefined,
    act: InstanceAct,
    target: InstanceTarget,
  ): Promise<void> {
    if (!target.projectId) {
      throw new ForbiddenException('This instance no longer has a project');
    }
    await this.assertCanInProject(
      user,
      INSTANCE_ACTS[act],
      instanceIn(act, target),
    );
  }

  /**
   * May this caller copy the real data of these applications there? Asked by
   * whatever starts such a copy, before it reads anything, and not on the route
   * alone: a key in a CI job is never asked to confirm.
   *
   * On every source: reading it, its data, and `data:copy`. On the destination:
   * creating and running what receives the copy. Every limit of the key counts
   * on both sides. What the platform runs for itself is never copied.
   */
  async assertCanCopyData(
    user: AuthenticatedUser | undefined,
    sources: ApplicationEntity[],
    destination: ProjectTarget,
  ): Promise<void> {
    if (!user) throw new ForbiddenException('Unauthenticated');
    if (!sources.length) {
      throw new ForbiddenException(
        'No application to copy data from was named',
      );
    }
    for (const source of sources) {
      if (
        isPlatformOwned(source) ||
        source.category === ApplicationCategory.SYSTEM
      ) {
        throw new ForbiddenException(
          `'${source.slug}' is part of Flui itself, so its data cannot be copied`,
        );
      }
      for (const permission of [
        IAM_PERMISSION.APP_READ,
        IAM_PERMISSION.DATA_ACCESS,
        IAM_PERMISSION.DATA_COPY,
      ]) {
        if (ceilingWithholds(user, permission)) {
          throw new ForbiddenException(ceilingRefusal(permission, user));
        }
        await this.assertCan(user, permission, source);
      }
    }
    for (const permission of [
      IAM_PERMISSION.APP_CREATE,
      IAM_PERMISSION.APP_WRITE,
      IAM_PERMISSION.APP_DEPLOY,
    ]) {
      await this.assertCanInProject(user, permission, {
        ...destination,
        ...(destination.instance ? { instance: {} } : {}),
      });
    }
  }

  private async resourceFor(
    app: ApplicationEntity,
  ): Promise<ResourceAttributes> {
    const projectSlug =
      app.project?.slug ??
      (app.projectId
        ? (await this.projects.findOne({ where: { id: app.projectId } }))?.slug
        : undefined);
    const cluster =
      app.cluster ??
      (app.clusterId
        ? await this.clusters.findOne({ where: { id: app.clusterId } })
        : undefined);
    return this.toResource(app, projectSlug ?? undefined, cluster ?? undefined);
  }

  private toResource(
    app: ApplicationEntity,
    projectSlug?: string,
    cluster?: ClusterEntity | null,
  ): ResourceAttributes {
    return {
      slug: app.slug,
      type: app.category as 'system' | 'user',
      kind: app.kind,
      clusterId: app.clusterId,
      clusterName: cluster?.name,
      provider: cluster?.provider,
      project: projectSlug,
      tags: app.tags ?? [],
      owner: app.userId ?? null,
    };
  }

  private async lookups(apps: ApplicationEntity[]): Promise<{
    projectSlugById: Map<string, string>;
    clusterById: Map<string, ClusterEntity>;
  }> {
    const projectIds = [
      ...new Set(apps.map((a) => a.projectId).filter((x): x is string => !!x)),
    ];
    const clusterIds = [
      ...new Set(apps.map((a) => a.clusterId).filter((x): x is string => !!x)),
    ];
    const projects = projectIds.length
      ? await this.projects.findBy({ id: In(projectIds) })
      : [];
    const clusters = clusterIds.length
      ? await this.clusters.findBy({ id: In(clusterIds) })
      : [];
    return {
      projectSlugById: new Map(projects.map((p) => [p.id, p.slug])),
      clusterById: new Map(clusters.map((c) => [c.id, c])),
    };
  }
}

/**
 * Everything is asked of the project, except removing: whoever asked for the
 * instance and lost the project since may still take it away, and nothing else.
 */
function instanceIn(act: InstanceAct, target: InstanceTarget): ProjectTarget {
  return {
    projectId: target.projectId as string,
    clusterId: target.clusterId,
    instance: act === 'delete' ? { requestedBy: target.requestedBy } : {},
  };
}
