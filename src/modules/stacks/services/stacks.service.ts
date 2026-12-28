import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationCategory } from '../../applications/enums/application-category.enum';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { unitsOf } from '../core/stack-components.core';
import {
  StackLink,
  StackLinkSource,
  relatedTo,
} from '../core/stack-links.core';
import {
  CreateStackDto,
  SetStackComponentsDto,
  StackSharedDependencyRequestDto,
  UpdateStackDto,
} from '../dto/stack-request.dto';
import {
  StackDetailResponseDto,
  StackNoticeDto,
  StackNoticeKind,
  StackResponseDto,
  StackSuggestionDto,
  StackSuggestionsResponseDto,
} from '../dto/stack-response.dto';
import {
  SharedDependencyOnCopy,
  StackEntity,
  StackOrigin,
  StackSharedDependency,
} from '../entities/stack.entity';
import {
  STACK_CLONING_CODE,
  STACK_COMPONENT_ELSEWHERE_CODE,
  STACK_NOT_SAVED_CODE,
  applicationNotInProject,
  componentNameTaken,
  projectNotFound,
  stackConflict,
  stackNotFound,
} from '../stack-errors';
import { formatUtcMoment } from '../../backups/utils/backup-cron.util';
import { CloneFenceService } from '../data/clone-fence.service';
import {
  OpenStopsService,
  isHeldBy,
  isPastItsTime,
} from '../data/real/open-stops.service';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { copiesOf } from '../release-hold';
import { standingIn } from '../repositories/standing-instances';
import { StackLinksService } from './stack-links.service';
import { StackMembershipService, inProject } from './stack-membership.service';
import {
  SharedApps,
  StackUnit,
  computedStackDto,
  isMember,
  savedStackDto,
  stacksHolding,
} from './stack-view.util';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One project as one caller sees it. */
interface ProjectView {
  project: ProjectEntity;
  apps: ApplicationEntity[];
  readable: ReadonlySet<string>;
  installs: Map<string, CatalogInstallEntity>;
}

@Injectable()
export class StacksService {
  constructor(
    @InjectRepository(StackEntity)
    private readonly stacks: Repository<StackEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    @InjectRepository(ProjectEntity)
    private readonly projects: Repository<ProjectEntity>,
    private readonly access: ApplicationAccessService,
    private readonly membership: StackMembershipService,
    private readonly links: StackLinksService,
    private readonly fence: CloneFenceService,
    private readonly openStops: OpenStopsService,
  ) {}

  /** The saved stacks, then every install and application in none, as stacks of their own. */
  async list(
    user: AuthenticatedUser,
    projectId: string,
  ): Promise<StackResponseDto[]> {
    const view = await this.open(user, projectId);
    const stacks = await this.stacks.find({
      where: { projectId, deletedAt: IsNull() },
    });
    const visible: StackEntity[] = [];
    for (const stack of stacks) {
      if (await this.maySee(user, stack, view)) visible.push(stack);
    }
    const shared = await this.sharedApps(user, visible);
    return [
      ...visible.map((stack) => this.savedDto(stack, view, shared)),
      ...this.ungrouped(view, stacks).map((unit) =>
        computedStackDto(projectId, unit, view.readable),
      ),
    ].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  async get(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ): Promise<StackDetailResponseDto> {
    const view = await this.open(user, projectId);
    if (!UUID.test(stackId)) {
      const stacks = await this.stacks.find({
        where: { projectId, deletedAt: IsNull() },
      });
      const computed = this.ungrouped(view, stacks)
        .map((unit) => computedStackDto(projectId, unit, view.readable))
        .find((stack) => stack.id === stackId);
      if (!computed) throw stackNotFound();
      return { ...computed, notices: [] };
    }
    const stack = await this.saved(projectId, stackId);
    if (!(await this.maySee(user, stack, view))) throw stackNotFound();
    return this.detail(user, stack, view);
  }

  async create(
    user: AuthenticatedUser,
    projectId: string,
    dto: CreateStackDto,
  ): Promise<StackDetailResponseDto> {
    const view = await this.open(user, projectId);
    const requested = await this.requestedApps(user, view, dto.components);
    const { clusterId } = requested[0];
    await this.access.assertCanInProject(user, IAM_PERMISSION.APP_WRITE, {
      projectId,
      clusterId,
    });
    await this.assertMayChange(user, view, requested);
    const stack = await this.membership.create({
      project: view.project,
      clusterId,
      name: dto.name,
      origin: StackOrigin.GROUPED,
      createdBy: ownerUserIdFor(user.userId),
      components: dto.components,
      sharedDependencies: await this.declared(
        user,
        dto.sharedDependencies ?? [],
        [],
      ),
    });
    return this.get(user, projectId, stack.id);
  }

  async setComponents(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: SetStackComponentsDto,
  ): Promise<StackDetailResponseDto> {
    const { stack, view, members } = await this.openForChange(
      user,
      projectId,
      stackId,
    );
    const requested = await this.requestedApps(user, view, dto.components);
    const allowed = await this.assertMayChange(user, view, [
      ...members,
      ...requested,
    ]);
    await this.membership.setComponents({
      stackId: stack.id,
      project: view.project,
      components: dto.components,
      allowed,
      sharedDependencies:
        dto.sharedDependencies &&
        (await this.declared(
          user,
          dto.sharedDependencies,
          stack.sharedDependencies,
        )),
    });
    return this.get(user, projectId, stackId);
  }

  async update(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: UpdateStackDto,
  ): Promise<StackDetailResponseDto> {
    const { stack, view, members } = await this.openForChange(
      user,
      projectId,
      stackId,
    );
    const allowed = await this.assertMayChange(user, view, members);
    await this.membership.rename(stack.id, projectId, dto.name, allowed);
    return this.get(user, projectId, stackId);
  }

  async dissolve(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    /** Its temporary instances the person confirmed go too. */
    instances: string[] = [],
  ): Promise<void> {
    const { stack, view, members } = await this.openForChange(
      user,
      projectId,
      stackId,
    );
    const allowed = await this.assertMayChange(user, view, members);
    if (instances.length) {
      const rows = this.stacks.manager.getRepository(StackInstanceEntity);
      for (const instance of await standingIn(rows, { stackId: stack.id })) {
        await this.access.assertCanOnInstance(user, 'delete', instance);
      }
    }
    await this.membership.dissolve(
      stack.id,
      projectId,
      allowed,
      instances,
      (locked) => this.openFenceOf(locked),
    );
  }

  /** A copy that stopped may still be closed to its project, and nothing else would open its applications. */
  private async openFenceOf({
    id,
    name,
    clusterId,
    cloning,
  }: StackEntity): Promise<void> {
    if (!cloning?.realData) return;
    const { namespace } = cloning;
    try {
      await this.fence.open({ id, clusterId, namespace });
    } catch {
      throw stackConflict(
        STACK_CLONING_CODE,
        `The applications of "${name}" are still closed to the rest of the project, and the cluster does not answer, so they cannot be opened. Try again once it does.`,
      );
    }
  }

  /**
   * Whether the caller may add to a stack: by the same rule as setting its
   * components. Null when not, without saying what is in it.
   */
  async changeable(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ): Promise<ReadonlySet<string> | null> {
    try {
      const { view, members } = await this.openForChange(
        user,
        projectId,
        stackId,
      );
      return await this.assertMayChange(user, view, members);
    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof NotFoundException
      ) {
        return null;
      }
      throw error;
    }
  }

  /** What could go with an application. Proposes only: nothing is grouped by it. */
  async suggest(
    user: AuthenticatedUser,
    projectId: string,
    applicationId: string,
  ): Promise<StackSuggestionsResponseDto> {
    const view = await this.open(user, projectId);
    const [seed] = await this.requestedApps(user, view, [{ applicationId }]);
    const together = this.unitOf(view, seed).apps.filter((a) =>
      view.readable.has(a.id),
    );
    const start = new Set(together.map((a) => a.id));
    const around = await this.readableOn(user, seed.clusterId);
    const reasons = relatedTo([...start], await this.links.among(around));
    for (const sibling of together) {
      if (sibling.id === seed.id) continue;
      reasons.set(sibling.id, [
        {
          from: seed.id,
          to: sibling.id,
          source: StackLinkSource.SAME_INSTALL,
        },
      ]);
    }

    const byId = new Map(around.map((a) => [a.id, a]));
    const inThis = new Set(view.apps.map((a) => a.id));
    const holding = await stacksHolding(this.stacks.manager, [
      seed,
      ...around.filter((a) => reasons.has(a.id)),
    ]);
    const own = holding.get(seed.id)?.id;
    const components: StackSuggestionDto[] = [];
    const sharedDependencies: StackSuggestionDto[] = [];
    for (const [id, why] of reasons) {
      const app = byId.get(id);
      if (!app || app.category === ApplicationCategory.SYSTEM) continue;
      const stackId = holding.get(id)?.id ?? null;
      if (stackId && stackId === own) continue;
      const suggestion = suggestionDto(app, stackId, why);
      if (inThis.has(id) && !stackId) components.push(suggestion);
      else if (why.some((link) => link.to === id)) {
        sharedDependencies.push(suggestion);
      }
    }
    const byName = (a: StackSuggestionDto, b: StackSuggestionDto) =>
      a.name.localeCompare(b.name);
    return {
      applicationId,
      components: components.sort(byName),
      sharedDependencies: sharedDependencies.sort(byName),
    };
  }

  /**
   * Entering a project: reading it as a whole, or reading one of its
   * applications. What is shown afterwards is only what the caller may read.
   */
  private async open(
    user: AuthenticatedUser,
    projectId: string,
  ): Promise<ProjectView> {
    const project = await this.projects.findOne({ where: { id: projectId } });
    const apps = project
      ? await this.apps.find({ where: inProject(project) })
      : [];
    const readable = await this.access.filterReadable(user, apps);
    if (readable.length === 0) {
      await this.access.assertCanInProject(user, IAM_PERMISSION.APP_READ, {
        projectId,
      });
    }
    if (!project) {
      throw projectNotFound(projectId);
    }
    const installIds = [
      ...new Set(apps.map(installIdOf).filter((id): id is string => !!id)),
    ];
    const installs = installIds.length
      ? await this.installs.find({
          where: { id: In(installIds), deletedAt: IsNull() },
        })
      : [];
    return {
      project,
      apps,
      readable: new Set(readable.map((a) => a.id)),
      installs: new Map(installs.map((i) => [i.id, i])),
    };
  }

  private async openForChange(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ) {
    const view = await this.open(user, projectId);
    if (!UUID.test(stackId)) {
      throw stackConflict(
        STACK_NOT_SAVED_CODE,
        'These applications are not saved as a stack yet. Create a stack with them first.',
      );
    }
    const stack = await this.saved(projectId, stackId);
    if (!(await this.maySee(user, stack, view))) throw stackNotFound();
    await this.access.assertCanInProject(user, IAM_PERMISSION.APP_WRITE, {
      projectId,
      clusterId: stack.clusterId,
    });
    const members = view.apps.filter((a) => isMember(stack, a));
    return { stack, view, members };
  }

  private async saved(
    projectId: string,
    stackId: string,
  ): Promise<StackEntity> {
    const stack = await this.stacks.findOne({
      where: { id: stackId, projectId, deletedAt: IsNull() },
    });
    if (!stack) throw stackNotFound();
    return stack;
  }

  private async maySee(
    user: AuthenticatedUser,
    stack: StackEntity,
    view: ProjectView,
  ): Promise<boolean> {
    return (
      view.apps.some((a) => isMember(stack, a) && view.readable.has(a.id)) ||
      this.access.canInProject(user, IAM_PERMISSION.APP_READ, {
        projectId: stack.projectId,
        clusterId: stack.clusterId,
      })
    );
  }

  private savedDto(
    stack: StackEntity,
    view: ProjectView,
    shared: SharedApps,
  ): StackResponseDto {
    return savedStackDto(
      stack,
      view.apps.filter((a) => isMember(stack, a)),
      view.readable,
      view.installs,
      shared,
    );
  }

  private async detail(
    user: AuthenticatedUser,
    stack: StackEntity,
    view: ProjectView,
  ): Promise<StackDetailResponseDto> {
    const shared = await this.sharedApps(user, [stack]);
    return {
      ...this.savedDto(stack, view, shared),
      notices: [
        ...(await this.stopNotices(stack.id)),
        ...(await this.undeclaredLinks(user, stack, view)),
        ...stack.sharedDependencies
          .filter((d) => d.applicationId && !shared.live.has(d.applicationId))
          .map((d) => ({
            kind: StackNoticeKind.DEPENDENCY_GONE,
            message: `The shared dependency "${d.name}" was deleted. Remove it from the stack or point it at another application.`,
          })),
        ...view.apps
          .filter(
            (a) =>
              a.stackId === stack.id &&
              !isMember(stack, a) &&
              view.readable.has(a.id),
          )
          .map((a) => ({
            kind: StackNoticeKind.COMPONENT_MOVED,
            message: `"${a.name}" was moved to another cluster and is no longer part of this stack.`,
            applicationId: a.id,
          })),
      ],
    };
  }

  /** What a copy of it does to its applications now, whoever asked for that copy. */
  private async stopNotices(stackId: string): Promise<StackNoticeDto[]> {
    const copies = await copiesOf(this.stacks.manager, stackId);
    const notices: StackNoticeDto[] = [];
    const held = await Promise.all(
      copies.filter(isHeldBy).map(async (copy) => ({
        copy,
        left: isPastItsTime(copy)
          ? await this.openStops.look(copy)
          : ('in-time' as const),
      })),
    );
    for (const { copy, left } of held) {
      if (left === 'back') continue;
      const since = formatUtcMoment(new Date(copy.data.real.stop.at));
      const until = formatUtcMoment(new Date(copy.data.real.stop.until));
      notices.push({
        kind: StackNoticeKind.STOPPED_FOR_COPY,
        ...(copy.isPermanent ? {} : { instanceId: copy.id }),
        message: {
          'in-time': `Since ${since} applications of this stack are stopped, while the last of their data is copied. They start again by ${until}. One that keeps files waits until its last program has closed.`,
          stopped: `Applications of this stack were stopped at ${since}, while the last of their data was copied. They were to start again by ${until}, and not all of them did. Flui goes on trying.`,
          unseen: `Applications of this stack were stopped at ${since}, while the last of their data was copied, to start again by ${until}. Flui cannot see whether they did, because their cluster does not answer.`,
        }[left],
      });
    }
    return notices;
  }

  private async undeclaredLinks(
    user: AuthenticatedUser,
    stack: StackEntity,
    view: ProjectView,
  ): Promise<StackNoticeDto[]> {
    const members = new Set(
      view.apps
        .filter((a) => isMember(stack, a) && view.readable.has(a.id))
        .map((a) => a.id),
    );
    if (members.size === 0) return [];
    const around = await this.readableOn(user, stack.clusterId);
    const byId = new Map(around.map((a) => [a.id, a]));
    const declared = new Set(
      stack.sharedDependencies.map((d) => d.applicationId),
    );
    const notices = new Map<string, StackNoticeDto>();
    for (const link of await this.links.among(around, members)) {
      const pair = `${link.from}>${link.to}`;
      if (members.has(link.to) || declared.has(link.to)) continue;
      if (notices.has(pair)) continue;
      const named = link.variable ? ` through ${link.variable}` : '';
      notices.set(pair, {
        kind: StackNoticeKind.UNDECLARED_LINK,
        message: `"${byId.get(link.from)!.name}" uses "${byId.get(link.to)!.name}"${named}, which is not in this stack. Add it as a component or as a shared dependency.`,
        applicationId: link.from,
        linkedApplicationId: link.to,
        variable: link.variable,
      });
    }
    return [...notices.values()];
  }

  /** The components nobody grouped, of which the caller may read at least one application. */
  private ungrouped(view: ProjectView, stacks: StackEntity[]): StackUnit[] {
    const free = view.apps.filter(
      (a) =>
        a.category !== ApplicationCategory.SYSTEM &&
        !stacks.some((stack) => isMember(stack, a)),
    );
    return unitsOf(free, view.installs).filter((unit) =>
      unit.apps.some((a) => view.readable.has(a.id)),
    );
  }

  private unitOf(view: ProjectView, app: ApplicationEntity): StackUnit {
    return unitsOf(view.apps, view.installs).find((unit) =>
      unit.apps.some((a) => a.id === app.id),
    )!;
  }

  private async requestedApps(
    user: AuthenticatedUser,
    view: ProjectView,
    components: Array<{ applicationId: string }>,
  ): Promise<ApplicationEntity[]> {
    const requested: ApplicationEntity[] = [];
    for (const { applicationId } of components) {
      const app = view.apps.find((a) => a.id === applicationId);
      if (!app || !view.readable.has(app.id)) {
        throw await this.notHere(user, applicationId);
      }
      requested.push(app);
    }
    return requested;
  }

  /** Says "another project" only about an application the caller may read there. */
  private async notHere(user: AuthenticatedUser, applicationId: string) {
    const [app] = await this.readableByIds(user, [applicationId]);
    return app
      ? stackConflict(
          STACK_COMPONENT_ELSEWHERE_CODE,
          `"${app.name}" is not in this project. The components of a stack are all in one project; add it as a shared dependency instead.`,
        )
      : applicationNotInProject(applicationId);
  }

  /** Grouping writes on every application it touches, those that come with an install included. */
  private async assertMayChange(
    user: AuthenticatedUser,
    view: ProjectView,
    apps: ApplicationEntity[],
  ): Promise<ReadonlySet<string>> {
    const touched = new Map(
      apps
        .flatMap((app) => this.unitOf(view, app).apps)
        .map((app) => [app.id, app]),
    );
    for (const app of touched.values()) {
      if (!view.readable.has(app.id)) {
        throw new ForbiddenException(
          'This would change applications you do not have access to',
        );
      }
      await this.access.assertCan(user, IAM_PERMISSION.APP_WRITE, app);
    }
    return new Set(touched.keys());
  }

  /** The dependencies to store. Those the caller cannot see are kept, since they cannot have meant to drop them. */
  private async declared(
    user: AuthenticatedUser,
    requested: StackSharedDependencyRequestDto[],
    current: StackSharedDependency[],
  ): Promise<StackSharedDependency[]> {
    const wrong = requested.find(
      (d) => Boolean(d.applicationId) === Boolean(d.address),
    );
    if (wrong) {
      throw new BadRequestException(
        `Shared dependency "${wrong.name}": give either an application or an address.`,
      );
    }
    const { live, readable } = await this.sharedApps(user, [
      { sharedDependencies: current },
      { sharedDependencies: requested },
    ]);
    const missing = requested.find(
      (d) => d.applicationId && !readable.has(d.applicationId),
    );
    if (missing) {
      throw new NotFoundException(
        `Application ${missing.applicationId} not found`,
      );
    }
    const hidden = current.filter(
      (d) =>
        d.applicationId &&
        live.has(d.applicationId) &&
        !readable.has(d.applicationId),
    );
    const all = [
      ...requested.map((d) => ({
        name: d.name,
        ...(d.applicationId
          ? { applicationId: d.applicationId }
          : { address: d.address }),
        onCopy: d.onCopy ?? SharedDependencyOnCopy.SHARE,
      })),
      ...hidden,
    ];
    const names = all.map((d) => d.name);
    const twice = names.find((name, i) => names.indexOf(name) !== i);
    if (twice) throw componentNameTaken(twice);
    return all;
  }

  private async sharedApps(
    user: AuthenticatedUser,
    stacks: Array<{
      sharedDependencies: Array<Pick<StackSharedDependency, 'applicationId'>>;
    }>,
  ): Promise<SharedApps> {
    const ids = [
      ...new Set(
        stacks
          .flatMap((s) => s.sharedDependencies.map((d) => d.applicationId))
          .filter((id): id is string => !!id),
      ),
    ];
    if (ids.length === 0) return { live: new Set(), readable: new Map() };
    const live = await this.apps.find({
      where: { id: In(ids), stackInstanceId: IsNull(), deletedAt: IsNull() },
    });
    const readable = await this.access.filterReadable(user, live);
    return {
      live: new Set(live.map((a) => a.id)),
      readable: new Map(readable.map((a) => [a.id, a])),
    };
  }

  private async readableByIds(
    user: AuthenticatedUser,
    ids: string[],
  ): Promise<ApplicationEntity[]> {
    return this.access.filterReadable(
      user,
      await this.apps.find({ where: { id: In(ids), deletedAt: IsNull() } }),
    );
  }

  private async readableOn(
    user: AuthenticatedUser,
    clusterId: string,
  ): Promise<ApplicationEntity[]> {
    return this.access.filterReadable(
      user,
      await this.apps.find({
        where: { clusterId, stackInstanceId: IsNull(), deletedAt: IsNull() },
      }),
    );
  }
}

function suggestionDto(
  app: ApplicationEntity,
  stackId: string | null,
  reasons: StackLink[],
): StackSuggestionDto {
  return {
    applicationId: app.id,
    name: app.name,
    slug: app.slug,
    projectId: app.projectId ?? null,
    clusterId: app.clusterId,
    stackId,
    reasons: reasons.map((link) => ({
      source: link.source,
      fromApplicationId: link.from,
      toApplicationId: link.to,
      variable: link.variable,
    })),
  };
}
