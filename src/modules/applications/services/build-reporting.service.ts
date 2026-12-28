import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { applicationAccessWithheld } from '../../auth/utils/credential-ceiling.util';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RepositoryEntity } from '../../repositories/entities/repository.entity';
import { RepositoriesRepository } from '../../repositories/repositories/repositories.repository';
import {
  GitHubWorkflowService,
  fluiWorkflowFileName,
} from '../../repositories/services/github-workflow.service';
import { githubFailure } from '../../repositories/utils/github-failure';
import {
  FLUI_WEBHOOK_SECRET,
  isRepairedWebhookToken,
  newSharedWebhookToken,
  readsOwnWebhookSecret,
  readsSharedWebhookSecret,
  webhookSecretName,
} from '../../repositories/services/webhook-secret';
import {
  BuildReportingAppDto,
  BuildReportingDto,
  BuildReportingRepairDto,
} from '../dto/build-reporting.dto';
import { ApplicationEntity } from '../entities/application.entity';
import { GitBuildSourceConfig } from '../interfaces/source-config.interface';
import { ApplicationsRepository } from '../repositories/applications.repository';
import { githubUserOf, NOT_CONNECTED } from '../utils/reported-runs';
import { ApplicationAccessService } from './application-access.service';

/**
 * Repositories set up when all their applications shared one webhook secret.
 * Each application added to one replaced the secret and left the others
 * expecting the value before. GitHub never gives a secret back, so which one it
 * holds now is unknown and the repair writes a new one.
 */
@Injectable()
export class BuildReportingService {
  private readonly logger = new Logger(BuildReportingService.name);

  constructor(
    private readonly applications: ApplicationsRepository,
    private readonly repositories: RepositoriesRepository,
    private readonly github: GitHubWorkflowService,
    private readonly access: ApplicationAccessService,
  ) {}

  async view(user: AuthenticatedUser, id: string): Promise<BuildReportingDto> {
    const { app, repository } = await this.find(id);
    const connectionProblem = await this.connectionProblem(app, repository);
    const { needsRepair, reading } = await this.examine(
      user,
      repository,
      connectionProblem ? 'stored' : 'doubtful',
    ).catch((err) => {
      if (!(err instanceof ServiceUnavailableException)) throw err;
      return this.examine(user, repository, 'stored');
    });
    const visible = await this.access.filterReadable(user, reading);
    return {
      repository: repository?.repositoryFullName ?? null,
      connectionProblem,
      needsRepair,
      applications: visible.map(summary),
      hiddenApplications: reading.length - visible.length,
    };
  }

  /** Flui releases only what GitHub confirms, so builds it cannot read go nowhere. */
  private async connectionProblem(
    app: ApplicationEntity,
    repository: RepositoryEntity | null,
  ): Promise<string | null> {
    if (!repository) {
      const source = app.sourceConfig as GitBuildSourceConfig | undefined;
      return source?.repositoryId ? NOT_CONNECTED : null;
    }
    try {
      await this.github.assertRepositoryVisible(
        githubUserOf(app, repository),
        repository.owner,
        repository.repositoryName,
      );
      return null;
    } catch (err) {
      return githubFailure(err, repository.repositoryFullName).reason;
    }
  }

  /** `force` also when nothing looks wrong: GitHub never says what it holds. */
  async repair(
    user: AuthenticatedUser,
    id: string,
    { force = false }: { force?: boolean } = {},
  ): Promise<BuildReportingRepairDto> {
    const { repository } = await this.find(id);
    if (!repository) return { repaired: [], skipped: [] };
    return this.applications.withRepositorySecrets(
      `${repository.owner}/${repository.repositoryName}`,
      () => this.repairHeld(user, repository, force),
    );
  }

  private async repairHeld(
    user: AuthenticatedUser,
    repository: RepositoryEntity,
    force: boolean,
  ): Promise<BuildReportingRepairDto> {
    const { needsRepair, reading, skipped } = await this.examine(
      user,
      repository,
      force ? 'always' : 'doubtful',
    );
    if (!needsRepair && !force) return { repaired: [], skipped: [] };
    if (reading.length === 0) {
      throw new ConflictException(
        `No workflow of ${repository.repositoryFullName} reads the shared secret, so there is nothing to repair together. Deploy each application again from Flui to give it a secret of its own.`,
      );
    }
    await this.assertMayChange(user, reading);

    // An application whose new workflow still waits in a pull request reads the
    // shared secret now and its own once that is merged. Those come first, and
    // the shared one last on GitHub: refused before it, every build reports back
    // as it did. Failing after it is put right by the same call with `force`.
    const token = newSharedWebhookToken();
    for (const name of [
      ...reading.map((app) => webhookSecretName(app.slug)),
      FLUI_WEBHOOK_SECRET,
    ]) {
      await this.saveSecret(user.userId, repository, name, token);
    }
    await this.applications.replaceSharedWebhookToken(
      reading.map((app) => app.id),
      token,
    );
    this.logger.log(
      `Build reporting of ${repository.repositoryFullName} repaired for ${reading.length} application(s)`,
    );
    return { repaired: reading.map(summary), skipped: skipped.map(summary) };
  }

  private async saveSecret(
    userId: string,
    repository: RepositoryEntity,
    name: string,
    token: string,
  ): Promise<void> {
    try {
      await this.github.saveRepoSecret(
        userId,
        repository.owner,
        repository.repositoryName,
        name,
        token,
      );
    } catch (err) {
      throw new BadRequestException(
        `GitHub did not accept the new secret on ${repository.repositoryFullName} (${err.message}). The shared secret was not replaced, so builds still report back as before. Check that the GitHub connection may manage the secrets of this repository, then try again.`,
      );
    }
  }

  private async find(id: string): Promise<{
    app: ApplicationEntity;
    repository: RepositoryEntity | null;
  }> {
    const app = await this.applications.findByIdLite(id);
    if (!app) throw new NotFoundException(`Application ${id} not found`);
    const source = app.sourceConfig as GitBuildSourceConfig | undefined;
    const repository = source?.repositoryId
      ? await this.repositories.findOwnedById(source.repositoryId, app.userId)
      : null;
    return { app, repository };
  }

  /**
   * The stored values alone may differ without any harm, so GitHub is asked for
   * the workflows: when they are in doubt, always, or never.
   */
  private async examine(
    user: AuthenticatedUser,
    repository: RepositoryEntity | null,
    askGithub: 'doubtful' | 'always' | 'stored',
  ): Promise<{
    needsRepair: boolean;
    reading: ApplicationEntity[];
    skipped: ApplicationEntity[];
  }> {
    if (!repository) return { needsRepair: false, reading: [], skipped: [] };

    const sharing = await this.applications.findSharingWebhookSecret(
      repository.repositoryFullName,
    );
    const live = sharing.filter((app) => !app.deletedAt);
    const doubtful = disagree(live, sharing);
    if (askGithub === 'stored' || (askGithub === 'doubtful' && !doubtful)) {
      return { needsRepair: doubtful, reading: live, skipped: [] };
    }

    const reading: ApplicationEntity[] = [];
    const skipped: ApplicationEntity[] = [];
    // A deleted application, or one that has moved to a secret of its own, is
    // not to be repaired, but may have been the last to replace the shared one.
    const wrote = sharing.filter((app) => app.deletedAt);
    for (const app of live) {
      const workflow = await this.readWorkflow(user.userId, repository, app);
      const shares = workflow === null || readsSharedWebhookSecret(workflow);
      (shares ? reading : skipped).push(app);
      if (shares || readsOwnWebhookSecret(workflow, app.slug)) wrote.push(app);
    }
    return {
      needsRepair: disagree(reading, wrote),
      reading,
      skipped,
    };
  }

  private async assertMayChange(
    user: AuthenticatedUser,
    affected: ApplicationEntity[],
  ): Promise<void> {
    for (const app of affected) {
      const allowed =
        !applicationAccessWithheld(user, app.id, app.projectId ?? null) &&
        (await this.access.can(user, IAM_PERMISSION.APP_DEPLOY, app));
      if (!allowed) {
        throw new ForbiddenException(
          'This repair changes every application of the repository that shares the secret, and you may not deploy all of them. Ask someone who can, or deploy your own application again from Flui: it then gets a secret of its own.',
        );
      }
    }
  }

  private async readWorkflow(
    userId: string,
    repository: RepositoryEntity,
    app: ApplicationEntity,
  ): Promise<string | null> {
    const source = app.sourceConfig as GitBuildSourceConfig;
    try {
      return await this.github.readWorkflow(
        userId,
        repository.owner,
        repository.repositoryName,
        source.branch || repository.defaultBranch || 'main',
        { appId: app.id, workflowFileName: fluiWorkflowFileName(app.slug) },
      );
    } catch (err) {
      throw new ServiceUnavailableException(
        `GitHub did not say what the workflow of ${app.name} looks like (${err.message}). Nothing was changed; try again.`,
      );
    }
  }
}

/** Whether `reading` may expect something else than the last of `wrote` left. */
function disagree(
  reading: ApplicationEntity[],
  wrote: ApplicationEntity[],
): boolean {
  if (reading.length === 0) return false;
  const repaired =
    new Set(reading.map((app) => app.webhookToken)).size === 1 &&
    isRepairedWebhookToken(reading[0].webhookToken);
  return !repaired && new Set(wrote.map((app) => app.webhookToken)).size > 1;
}

function summary(app: ApplicationEntity): BuildReportingAppDto {
  return { id: app.id, name: app.name };
}
