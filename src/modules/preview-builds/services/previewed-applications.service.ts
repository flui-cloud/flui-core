import { Injectable, NotFoundException } from '@nestjs/common';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { GitBuildSourceConfig } from '../../applications/interfaces/source-config.interface';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { assertNotBeingDeleted } from '../../applications/services/release-gate.core';
import { githubUserOf } from '../../applications/utils/reported-runs';
import { RepositoriesRepository } from '../../repositories/repositories/repositories.repository';
import { notBuiltHere } from '../preview-errors';
import type { PreviewRepository } from './github-asking';

/** The applications previews are built of, each with the repository it is connected to. */
@Injectable()
export class PreviewedApplicationsService {
  constructor(
    private readonly applications: ApplicationsRepository,
    private readonly repositories: RepositoriesRepository,
  ) {}

  /** Throws when no preview of it could be built, whatever is in its repository. */
  async applicationOf(applicationId: string) {
    const app = await this.applications.findById(applicationId);
    if (!app) throw new NotFoundException('Application not found');
    assertNotBeingDeleted(app);
    if (!app.stackId) throw notBuiltHere(app.name, 'it is in no stack.');
    const source = app.sourceConfig as GitBuildSourceConfig | undefined;
    if (source?.type !== 'git_build' || !source.repositoryId) {
      throw notBuiltHere(app.name, 'it is not built from a repository.');
    }
    const repository = await this.linkedTo(app);
    if (!repository) {
      throw notBuiltHere(
        app.name,
        'its repository is no longer connected to Flui. Connect it again.',
      );
    }
    return { app, repository };
  }

  /** Null when it is no longer connected. */
  async linkedTo(app: ApplicationEntity): Promise<PreviewRepository | null> {
    const source = app.sourceConfig as GitBuildSourceConfig | undefined;
    const linked =
      source?.repositoryId &&
      (await this.repositories.findOwnedById(source.repositoryId, app.userId));
    if (!linked) return null;
    return {
      userId: githubUserOf(app, linked),
      repositoryFullName: linked.repositoryFullName,
      owner: linked.owner,
      repositoryName: linked.repositoryName,
    };
  }
}
