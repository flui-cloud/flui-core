import { randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { previewSecretNames } from '../../flui-registry/registry-image';
import { FluiRegistryPublisherService } from '../../flui-registry/services/flui-registry-publisher.service';
import {
  GitHubWorkflowService,
  WorkflowDelivery,
} from '../../repositories/services/github-workflow.service';
import { describeError } from '../../shared/utils/error.util';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { forkWorkflowFileName } from '../core/fork-workflow.core';
import {
  previewKeySecretName,
  previewWorkflowFileName,
} from '../core/preview-workflow.core';
import {
  FORKS_PROPOSAL,
  PROPOSAL,
  pathOf,
  sameRepository,
} from '../core/preview-workflow-files.core';
import { PreviewWorkflowEntity } from '../entities/preview-workflow.entity';
import {
  forkRegistry,
  notBuiltHere,
  repositoryChanged,
  workflowMissing,
} from '../preview-errors';
import type { PreviewRepository, RepositoryIdentity } from './github-asking';
import { PreviewGithubService } from './preview-github.service';
import { PreviewWorkflowFilesService } from './preview-workflow-files.service';
import {
  PreviewLeftovers,
  PreviewWorkflowRemovalService,
  RemovedPreviewWorkflow,
} from './preview-workflow-removal.service';
import { PreviewedApplicationsService } from './previewed-applications.service';

export type {
  PreviewLeftovers,
  RemovedPreviewWorkflow,
} from './preview-workflow-removal.service';

export interface PreviewWorkflowChoice {
  /** Build every pull request of the repository by itself. Off when not said. */
  automatic?: boolean;
}

/** What setting previews up writes into the repository. */
export interface PreviewWorkflowPlan {
  repository: string;
  branch: string;
  path: string;
  workflowYaml: string;
  secrets: string[];
}

export interface InstalledPreviewWorkflow {
  workflowUrl: string;
  /** Set when it was proposed: nothing is built until somebody merges it. */
  pullRequestUrl?: string;
}

/** An application that can have previews, with its repository and its workflow. */
export interface PreviewSubject {
  app: ApplicationEntity;
  repository: PreviewRepository;
  workflow: PreviewWorkflowEntity;
}

/** Puts the workflow that builds previews in the repository of an application, and takes it away. */
@Injectable()
export class PreviewWorkflowsService {
  private readonly logger = new Logger(PreviewWorkflowsService.name);

  constructor(
    @InjectRepository(PreviewWorkflowEntity)
    private readonly workflows: Repository<PreviewWorkflowEntity>,
    private readonly applications: ApplicationsRepository,
    private readonly previewed: PreviewedApplicationsService,
    private readonly files: PreviewWorkflowFilesService,
    private readonly removal: PreviewWorkflowRemovalService,
    private readonly registry: FluiRegistryPublisherService,
    private readonly github: PreviewGithubService,
    private readonly commits: GitHubWorkflowService,
    private readonly encryption: EncryptionService,
  ) {}

  /** Writes nothing. */
  async plan(
    applicationId: string,
    choice: PreviewWorkflowChoice = {},
  ): Promise<PreviewWorkflowPlan> {
    const { app, repository } =
      await this.previewed.applicationOf(applicationId);
    return this.files.render(
      app,
      repository,
      await this.identityFor(app, repository),
      choice,
    );
  }

  /**
   * Its secrets first, so the file never lands without what it reads. The
   * commit starts no build of its own: on the branch the application is
   * released from, that would be a release.
   */
  async install(
    applicationId: string,
    choice: PreviewWorkflowChoice & { delivery?: WorkflowDelivery } = {},
  ): Promise<InstalledPreviewWorkflow> {
    const { repository } = await this.previewed.applicationOf(applicationId);
    return this.applications.withRepositorySecrets(
      repository.repositoryFullName,
      async () => {
        const { app } = await this.previewed.applicationOf(applicationId);
        const now = await this.identityFor(app, repository);
        const plan = await this.files.render(app, repository, now, choice);
        const { userId } = repository;
        const { owner, name: repositoryName } = now;
        const save = (name: string, value: string) =>
          this.commits.saveRepoSecret(
            userId,
            owner,
            repositoryName,
            name,
            value,
          );

        const known = await this.withKey(applicationId);
        const key =
          known?.stackId === app.stackId
            ? this.encryption.decrypt(known.keySealed)
            : `flui_pv_${randomBytes(32).toString('base64url')}`;
        await save(previewKeySecretName(app.slug), key);
        if (plan.registryHost) {
          const names = previewSecretNames(app.slug);
          const { username, password } =
            await this.registry.issuePreviewCredential(app.id);
          await save(names.username, username);
          await save(names.password, password);
        }

        const delivery = choice.delivery ?? 'push';
        const forks = !!known?.forks && !!plan.registryHost;
        const commit = await this.commits.commitWorkflowOnly(
          userId,
          owner,
          repositoryName,
          plan.branch,
          plan.workflowYaml,
          {
            workflowFileName: previewWorkflowFileName(app.slug),
            delivery,
            message: `chore: add Flui preview workflow${delivery === 'push' ? '\n\n[skip ci]' : ''}`,
            proposal: PROPOSAL,
            onlyIfChanged: true,
            ...(forks
              ? { others: { [forkWorkflowFileName(app.slug)]: plan.forksYaml } }
              : {}),
          },
        );
        await this.workflows.save({
          applicationId,
          slug: app.slug,
          githubRepositoryId: now.id,
          repositoryFullName: now.fullName,
          stackId: app.stackId,
          keySealed: this.encryption.encrypt(key),
          branch: plan.branch,
          imageName: plan.imageName,
          registryHost: plan.registryHost,
          automatic: choice.automatic ?? false,
          forks,
          delivery,
        });
        await this.removal
          .withdrawRemoval(applicationId)
          .catch((error) =>
            this.logger.warn(
              `Pull request that removes previews may still be open in ${now.fullName}: ${describeError(error)}`,
            ),
          );
        return {
          workflowUrl: commit.workflowUrl,
          ...(commit.pullRequestUrl
            ? { pullRequestUrl: commit.pullRequestUrl }
            : {}),
        };
      },
    );
  }

  /** The file for pull requests of other repositories. Writes nothing. */
  async planForks(applicationId: string): Promise<PreviewWorkflowPlan> {
    const { app, repository } = await this.readyForForks(applicationId);
    const plan = await this.files.render(
      app,
      repository,
      await this.identityFor(app, repository),
      {},
    );
    return {
      repository: plan.repository,
      branch: plan.branch,
      path: pathOf(forkWorkflowFileName(app.slug)),
      workflowYaml: plan.forksYaml,
      // Those the other workflow has already: only the half that runs none of their code reads them.
      secrets: plan.secrets.slice(1),
    };
  }

  async installForks(
    applicationId: string,
    { delivery = 'push' }: { delivery?: WorkflowDelivery } = {},
  ): Promise<InstalledPreviewWorkflow> {
    const { repository } = await this.readyForForks(applicationId);
    return this.applications.withRepositorySecrets(
      repository.repositoryFullName,
      async () => {
        const { app } = await this.readyForForks(applicationId);
        const now = await this.identityFor(app, repository);
        const { workflowYaml, branch } = await this.planForks(applicationId);
        const { workflowUrl, pullRequestUrl } =
          await this.commits.commitWorkflowOnly(
            repository.userId,
            now.owner,
            now.name,
            branch,
            workflowYaml,
            {
              workflowFileName: forkWorkflowFileName(app.slug),
              delivery,
              message: `chore: add Flui preview workflow for forks${delivery === 'push' ? '\n\n[skip ci]' : ''}`,
              proposal: FORKS_PROPOSAL,
              onlyIfChanged: true,
            },
          );
        await this.workflows.update(
          { applicationId },
          {
            forks: true,
            ...(delivery === 'pull-request' ? { delivery } : {}),
          },
        );
        return { workflowUrl, ...(pullRequestUrl ? { pullRequestUrl } : {}) };
      },
    );
  }

  /** Only that file: the previews of the repository itself go on. */
  removeForks(
    applicationId: string,
    { delivery = 'push' }: { delivery?: WorkflowDelivery } = {},
  ): Promise<RemovedPreviewWorkflow> {
    return this.removal.takeAway(applicationId, delivery, 'forks');
  }

  /**
   * Takes away what `install` put in the repository, the file first so nothing
   * runs without its secrets. The images stay on record until they are cleaned
   * up. Nothing is ever deleted from a repository that is not the same one.
   */
  async remove(
    applicationId: string,
    { delivery = 'push' }: { delivery?: WorkflowDelivery } = {},
  ): Promise<RemovedPreviewWorkflow> {
    return this.removal.takeAway(applicationId, delivery, 'all');
  }

  /** Also for an application that was deleted. Null when it has no previews. */
  leftovers(applicationId: string): Promise<PreviewLeftovers | null> {
    return this.removal.leftovers(applicationId);
  }

  /** The account the packages of an application are read with. */
  async accountOf(applicationId: string): Promise<string | null> {
    const app = await this.applications.findById(applicationId);
    if (!app) return null;
    return (await this.previewed.linkedTo(app))?.userId ?? app.userId ?? null;
  }

  /** The repository of an application, set up or not, when GitHub says it is this one. */
  async linkedAs(
    applicationId: string,
    githubId: string,
  ): Promise<PreviewRepository | null> {
    const app = await this.applications.findById(applicationId);
    const linked = app && (await this.previewed.linkedTo(app));
    if (!linked) return null;
    const { id } = await this.github.identify(linked);
    return id === githubId ? { ...linked, githubId } : null;
  }

  /** Throws when no preview of the application can be built. */
  async subject(applicationId: string): Promise<PreviewSubject> {
    const { app, repository } =
      await this.previewed.applicationOf(applicationId);
    const workflow = await this.workflows.findOne({ where: { applicationId } });
    if (!workflow) {
      throw workflowMissing(
        app.name,
        'its repository has no preview workflow.',
      );
    }
    if (workflow.stackId !== app.stackId) {
      throw workflowMissing(
        app.name,
        'its preview workflow was set up for another stack. Set it up again.',
      );
    }
    return {
      app,
      repository: { ...repository, githubId: workflow.githubRepositoryId },
      workflow,
    };
  }

  /** The key its builds sign with, for as long as it stays in the stack it was made for. */
  async keyOf(
    applicationId: string,
  ): Promise<{ key: string; stackId: string } | null> {
    const row = await this.withKey(applicationId);
    if (!row) return null;
    const app = await this.applications.findById(applicationId);
    if (!app) return null;
    if (app.stackId !== row.stackId) return null;
    return {
      key: this.encryption.decrypt(row.keySealed),
      stackId: row.stackId,
    };
  }

  private withKey(
    applicationId: string,
  ): Promise<PreviewWorkflowEntity | null> {
    return this.workflows
      .createQueryBuilder('w')
      .addSelect('w.keySealed')
      .where('w.applicationId = :applicationId', { applicationId })
      .getOne();
  }

  /** The repository to set previews up in: the same as before, if there was one. */
  private async identityFor(
    app: ApplicationEntity,
    repository: PreviewRepository,
  ): Promise<RepositoryIdentity> {
    const known = await this.workflows.findOne({
      where: { applicationId: app.id },
    });
    const now = await this.github.identify(repository);
    if (sameRepository(known, repository, now)) return now;
    const moved = `was moved to ${now.fullName}.`;
    if (!known) {
      throw notBuiltHere(
        app.name,
        `its repository ${moved} Connect it to Flui again there.`,
      );
    }
    throw repositoryChanged(
      repository.repositoryFullName,
      known.githubRepositoryId === now.id
        ? `it ${moved}`
        : 'another repository has that name now.',
    );
  }

  private async readyForForks(applicationId: string): Promise<PreviewSubject> {
    const subject = await this.subject(applicationId);
    const host = await this.registry.currentHost();
    if (!host || subject.workflow.registryHost !== host) {
      throw forkRegistry(subject.app.name);
    }
    return subject;
  }
}
