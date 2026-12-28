import {
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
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
import { applicationAccessWithheld } from '../../auth/utils/credential-ceiling.util';
import { ApplicationEntity } from '../entities/application.entity';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import {
  SANDBOX_SLOT_GATE,
  SandboxSlotGate,
} from '../../sandbox/gate/sandbox-slot-gate';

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
  async filterReadable(
    user: AuthenticatedUser,
    apps: ApplicationEntity[],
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
    return withinCeiling.filter((a) =>
      this.policy.can(
        access,
        IAM_PERMISSION.APP_READ,
        this.toResource(
          a,
          a.projectId ? projectSlugById.get(a.projectId) : undefined,
          clusterById.get(a.clusterId),
        ),
      ),
    );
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
      const permissions = this.policy.permissionsOn(access, resource);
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
    if (!user) return Promise.resolve(false);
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

  /** True if the caller may perform `action` on this app. */
  async can(
    user: AuthenticatedUser,
    action: string,
    app: ApplicationEntity,
  ): Promise<boolean> {
    const access = await this.policy.resolveAccess(this.principalFrom(user));
    if (access.isAdmin) return true;
    return this.policy.can(access, action, await this.resourceFor(app));
  }

  /** The same question about everything in a project, whoever made it. */
  async canInProject(
    user: AuthenticatedUser,
    action: string,
    projectId: string,
  ): Promise<boolean> {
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
    if (!(await this.can(user, action, app))) {
      throw new ForbiddenException(
        `Not allowed to ${action} on application '${app.slug}'`,
      );
    }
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
    },
  ): Promise<PrincipalAccess> {
    if (!user) throw new ForbiddenException('Unauthenticated');
    const access = await this.policy.resolveAccess(this.principalFrom(user));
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
