import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { unitsOf } from '../core/stack-components.core';
import { StackSharedDependency } from '../entities/stack.entity';
import {
  STACK_COMPONENT_ELSEWHERE_CODE,
  applicationNotInProject,
  projectNotFound,
  stackConflict,
} from '../stack-errors';
import { inProject } from './stack-membership.service';
import { SharedApps, StackUnit } from './stack-view.util';

export interface ProjectView {
  project: ProjectEntity;
  apps: ApplicationEntity[];
  readable: ReadonlySet<string>;
  installs: Map<string, CatalogInstallEntity>;
}

/** One project as one caller sees it, and what else of Flui they may read. */
@Injectable()
export class ProjectViewsService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    @InjectRepository(ProjectEntity)
    private readonly projects: Repository<ProjectEntity>,
    private readonly access: ApplicationAccessService,
  ) {}

  /**
   * Entering a project: reading it as a whole, or reading one of its
   * applications. What is shown afterwards is only what the caller may read.
   */
  async open(user: AuthenticatedUser, projectId: string): Promise<ProjectView> {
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

  async requestedApps(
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

  async sharedApps(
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

  async readableOn(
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

export function unitOf(view: ProjectView, app: ApplicationEntity): StackUnit {
  return unitsOf(view.apps, view.installs).find((unit) =>
    unit.apps.some((a) => a.id === app.id),
  )!;
}
