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
import { PreviewWorkflowEntity } from '../../preview-builds/entities/preview-workflow.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { unitsOf } from '../core/stack-components.core';
import {
  CreateStackDto,
  SetStackComponentsDto,
  StackSharedDependencyRequestDto,
  UpdateStackDto,
} from '../dto/stack-request.dto';
import {
  StackDetailResponseDto,
  StackPreviewFilesDto,
  StackResponseDto,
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
  STACK_NOT_SAVED_CODE,
  componentNameTaken,
  stackConflict,
  stackNotFound,
} from '../stack-errors';
import { CloneFenceService } from '../data/clone-fence.service';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { standingIn } from '../repositories/standing-instances';
import {
  ProjectViewsService,
  type ProjectView,
  unitOf,
} from './project-views.service';
import { StackSuggestionsService } from './stack-suggestions.service';
import { StackNoticesService } from './stack-notices.service';
import { StackMembershipService } from './stack-membership.service';
import {
  SharedApps,
  StackUnit,
  computedStackDto,
  isMember,
  savedStackDto,
} from './stack-view.util';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class StacksService {
  constructor(
    @InjectRepository(StackEntity)
    private readonly stacks: Repository<StackEntity>,
    private readonly access: ApplicationAccessService,
    private readonly membership: StackMembershipService,
    private readonly fence: CloneFenceService,
    private readonly views: ProjectViewsService,
    private readonly suggestions: StackSuggestionsService,
    private readonly notices: StackNoticesService,
  ) {}

  /** The saved stacks, then every install and application in none, as stacks of their own. */
  async list(
    user: AuthenticatedUser,
    projectId: string,
  ): Promise<StackResponseDto[]> {
    const view = await this.views.open(user, projectId);
    const stacks = await this.stacks.find({
      where: { projectId, deletedAt: IsNull() },
    });
    const visible: StackEntity[] = [];
    for (const stack of stacks) {
      if (await this.maySee(user, stack, view)) visible.push(stack);
    }
    const shared = await this.views.sharedApps(user, visible);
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
    const view = await this.views.open(user, projectId);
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
    const view = await this.views.open(user, projectId);
    const requested = await this.views.requestedApps(
      user,
      view,
      dto.components,
    );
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
    const requested = await this.views.requestedApps(
      user,
      view,
      dto.components,
    );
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
  suggest(
    user: AuthenticatedUser,
    projectId: string,
    applicationId: string,
  ): Promise<StackSuggestionsResponseDto> {
    return this.suggestions.suggest(user, projectId, applicationId);
  }

  private async openForChange(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ) {
    const view = await this.views.open(user, projectId);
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
    const shared = await this.views.sharedApps(user, [stack]);
    return {
      ...this.savedDto(stack, view, shared),
      notices: await this.notices.of(user, stack, view, shared),
      previewFiles: await this.previewFilesOf(
        view.apps.filter((a) => isMember(stack, a) && view.readable.has(a.id)),
      ),
    };
  }

  private async previewFilesOf(
    members: ApplicationEntity[],
  ): Promise<StackPreviewFilesDto[]> {
    if (!members.length) return [];
    const rows = await this.stacks.manager
      .getRepository(PreviewWorkflowEntity)
      .find({ where: { applicationId: In(members.map((a) => a.id)) } });
    return rows.map((r) => ({
      applicationId: r.applicationId,
      repository: r.repositoryFullName,
    }));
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

  /** Grouping writes on every application it touches, those that come with an install included. */
  private async assertMayChange(
    user: AuthenticatedUser,
    view: ProjectView,
    apps: ApplicationEntity[],
  ): Promise<ReadonlySet<string>> {
    const touched = new Map(
      apps.flatMap((app) => unitOf(view, app).apps).map((app) => [app.id, app]),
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
    const { live, readable } = await this.views.sharedApps(user, [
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
}
