import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'node:crypto';
import { Like, Repository } from 'typeorm';
import { repositoryOf } from '../../../common/utils/image-repository';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { GitBuildSourceConfig } from '../../applications/interfaces/source-config.interface';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { ApplicationSourceDeployService } from '../../applications/services/application-source-deploy.service';
import { ApplicationWorkflowService } from '../../applications/services/application-workflow.service';
import { assertNotBeingDeleted } from '../../applications/services/release-gate.core';
import { githubUserOf } from '../../applications/utils/reported-runs';
import {
  fluiImageName,
  forkImagesOf,
  previewImagesOf,
  previewSecretNames,
} from '../../flui-registry/registry-image';
import { FluiRegistryPublisherService } from '../../flui-registry/services/flui-registry-publisher.service';
import { RepositoriesRepository } from '../../repositories/repositories/repositories.repository';
import {
  GitHubWorkflowService,
  WorkflowDelivery,
} from '../../repositories/services/github-workflow.service';
import { assertWorkflowValues } from '../../repositories/utils/workflow-values';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { PreviewBuildStatus } from '../core/preview-build.core';
import { forkWorkflow, forkWorkflowFileName } from '../core/fork-workflow.core';
import {
  PROPOSAL_BRANCHES,
  previewKeySecretName,
  previewPackageOf,
  previewWorkflow,
  previewWorkflowFileName,
} from '../core/preview-workflow.core';
import { PreviewBuildEntity } from '../entities/preview-build.entity';
import { PreviewWorkflowEntity } from '../entities/preview-workflow.entity';
import {
  forkRegistry,
  notBuiltHere,
  repositoryChanged,
  workflowMissing,
} from '../preview-errors';
import {
  PreviewGithubService,
  PreviewRepository,
  RepositoryIdentity,
} from './preview-github.service';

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

/** What previews put outside Flui, that only a person takes away. */
export interface PreviewLeftovers {
  repository: string;
  branch: string;
  path: string;
  /** The file for pull requests of other repositories, when there is one. */
  forksPath: string | null;
  secrets: string[];
  /** Packages of images on GitHub. */
  packages: string[];
}

export interface RemovedPreviewWorkflow {
  /** False while the removal is only proposed: previews go on until it is merged and this is asked again. */
  removed: boolean;
  pullRequestUrl?: string;
  /** Set when the repository is out of reach or another one now: what may still be in it. */
  left: PreviewLeftovers | null;
}

/** An application that can have previews, with its repository and its workflow. */
export interface PreviewSubject {
  app: ApplicationEntity;
  repository: PreviewRepository;
  workflow: PreviewWorkflowEntity;
}

const PROPOSAL = {
  branch: PROPOSAL_BRANCHES.add,
  title: 'Add the Flui preview workflow',
  body:
    'Flui opened this instead of pushing to your branch.\n\n' +
    'It adds a second build workflow, used only for temporary copies of this application. Its images go to a package of their own and it never releases anything.\n\n' +
    '**The builds use your Actions minutes.** Close this pull request and nothing happens.',
};

const REMOVAL = {
  branch: PROPOSAL_BRANCHES.remove,
  title: 'Remove the Flui preview workflow',
  body:
    'Flui opened this instead of pushing to your branch.\n\n' +
    'It takes away the workflow that builds temporary copies of this application. The releases are not touched. Merge it, then remove the previews in Flui once more to delete their secrets too.',
};

const FORKS_PROPOSAL = {
  branch: PROPOSAL_BRANCHES.add,
  title: 'Add the Flui preview workflow for forks',
  body:
    'Flui opened this instead of pushing to your branch.\n\n' +
    'It builds the pull requests that come from other repositories, asking GitHub for a token that only reads and using no secret. In a private repository, leave off the settings of GitHub that send secrets or write tokens to the workflows of forks: they would undo this. A second job, which runs only from this branch, publishes the image without running it.\n\n' +
    '**The builds use your Actions minutes.** Close this pull request and nothing happens.',
};

/** Puts the workflow that builds previews in the repository of an application, and takes it away. */
@Injectable()
export class PreviewWorkflowsService {
  constructor(
    @InjectRepository(PreviewWorkflowEntity)
    private readonly workflows: Repository<PreviewWorkflowEntity>,
    @InjectRepository(PreviewBuildEntity)
    private readonly previews: Repository<PreviewBuildEntity>,
    private readonly applications: ApplicationsRepository,
    private readonly repositories: RepositoriesRepository,
    private readonly source: ApplicationSourceDeployService,
    private readonly builds: ApplicationWorkflowService,
    private readonly registry: FluiRegistryPublisherService,
    private readonly github: PreviewGithubService,
    private readonly commits: GitHubWorkflowService,
    private readonly encryption: EncryptionService,
    private readonly config: ConfigService,
  ) {}

  /** Writes nothing. */
  async plan(
    applicationId: string,
    choice: PreviewWorkflowChoice = {},
  ): Promise<PreviewWorkflowPlan> {
    const { app, repository } = await this.applicationOf(applicationId);
    return this.render(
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
    const { repository } = await this.applicationOf(applicationId);
    return this.applications.withRepositorySecrets(
      repository.repositoryFullName,
      async () => {
        const { app } = await this.applicationOf(applicationId);
        const now = await this.identityFor(app, repository);
        const plan = await this.render(app, repository, now, choice);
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
        });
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
    const plan = await this.render(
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
            },
          );
        await this.workflows.update({ applicationId }, { forks: true });
        return { workflowUrl, ...(pullRequestUrl ? { pullRequestUrl } : {}) };
      },
    );
  }

  /** Only that file: the previews of the repository itself go on. */
  removeForks(
    applicationId: string,
    { delivery = 'push' }: { delivery?: WorkflowDelivery } = {},
  ): Promise<RemovedPreviewWorkflow> {
    return this.takeAway(applicationId, delivery, 'forks');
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
    return this.takeAway(applicationId, delivery, 'all');
  }

  private async takeAway(
    applicationId: string,
    delivery: WorkflowDelivery,
    what: 'all' | 'forks',
  ): Promise<RemovedPreviewWorkflow> {
    const app = await this.applications.findById(applicationId);
    if (!app) throw new NotFoundException('Application not found');
    const known = await this.workflows.findOne({ where: { applicationId } });
    if (!known || (what === 'forks' && !known.forks)) {
      return { removed: true, left: null };
    }
    const linked = await this.linkedTo(app);
    if (!linked) return this.forgetHere(applicationId, what);
    const now = await this.github.identify(linked);
    if (!sameRepository(known, linked, now)) {
      return this.forgetHere(applicationId, what);
    }

    const repository = { ...linked, githubId: known.githubRepositoryId };
    return this.applications.withRepositorySecrets(
      repository.repositoryFullName,
      async () => {
        const there: string[] = [];
        for (const file of [
          ...(what === 'all' ? [previewWorkflowFileName(known.slug)] : []),
          ...(known.forks ? [forkWorkflowFileName(known.slug)] : []),
        ]) {
          const path = pathOf(file);
          if (await this.github.hasFile(repository, path, known.branch)) {
            there.push(file);
          }
        }
        const [first, ...others] = there;
        if (first) {
          const commit = await this.commits.commitWorkflowOnly(
            repository.userId,
            now.owner,
            now.name,
            known.branch,
            null,
            {
              workflowFileName: first,
              ...(others.length
                ? { others: Object.fromEntries(others.map((f) => [f, null])) }
                : {}),
              delivery,
              message: `chore: remove Flui preview workflow${delivery === 'push' ? '\n\n[skip ci]' : ''}`,
              proposal: REMOVAL,
            },
          );
          if (delivery === 'pull-request') {
            return {
              removed: false,
              pullRequestUrl: commit.pullRequestUrl,
              left: null,
            };
          }
        }
        if (what === 'forks') {
          await this.workflows.update({ applicationId }, { forks: false });
          return { removed: true, left: null };
        }
        for (const name of secretsOf(known)) {
          await this.github.forgetSecret(repository, name);
        }
        await this.forget(applicationId);
        return { removed: true, left: null };
      },
    );
  }

  /** Also for an application that was deleted. Null when it has no previews. */
  async leftovers(applicationId: string): Promise<PreviewLeftovers | null> {
    const known = await this.workflows.findOne({ where: { applicationId } });
    if (!known) return null;
    const onGithub = await this.previews.find({
      where: {
        applicationId,
        status: PreviewBuildStatus.READY,
        imageRef: Like('ghcr.io/%'),
      },
      select: { id: true, imageRef: true },
    });
    return {
      repository: known.repositoryFullName,
      branch: known.branch,
      path: pathOf(previewWorkflowFileName(known.slug)),
      forksPath: known.forks ? pathOf(forkWorkflowFileName(known.slug)) : null,
      secrets: secretsOf(known),
      packages: [...new Set(onGithub.map((b) => repositoryOf(b.imageRef)))],
    };
  }

  /** The account the packages of an application are read with. */
  async accountOf(applicationId: string): Promise<string | null> {
    const app = await this.applications.findById(applicationId);
    if (!app) return null;
    return (await this.linkedTo(app))?.userId ?? app.userId ?? null;
  }

  /** The repository of an application, set up or not, when GitHub says it is this one. */
  async linkedAs(
    applicationId: string,
    githubId: string,
  ): Promise<PreviewRepository | null> {
    const app = await this.applications.findById(applicationId);
    const linked = app && (await this.linkedTo(app));
    if (!linked) return null;
    const { id } = await this.github.identify(linked);
    return id === githubId ? { ...linked, githubId } : null;
  }

  /** Throws when no preview of the application can be built. */
  async subject(applicationId: string): Promise<PreviewSubject> {
    const { app, repository } = await this.applicationOf(applicationId);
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
    const app = row && (await this.applications.findById(applicationId));
    if (!app || app.stackId !== row.stackId) return null;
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

  private async applicationOf(applicationId: string) {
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

  private async linkedTo(
    app: ApplicationEntity,
  ): Promise<PreviewRepository | null> {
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

  /** Previews end here, and what is in the repository is for a person to look at. */
  private async forgetHere(
    applicationId: string,
    what: 'all' | 'forks',
  ): Promise<RemovedPreviewWorkflow> {
    const left = await this.leftovers(applicationId);
    if (what === 'all') {
      await this.forget(applicationId);
      return { removed: true, left };
    }
    await this.workflows.update({ applicationId }, { forks: false });
    return {
      removed: true,
      left: { ...left, path: left.forksPath, secrets: [], packages: [] },
    };
  }

  private async readyForForks(applicationId: string): Promise<PreviewSubject> {
    const subject = await this.subject(applicationId);
    const host = await this.registry.currentHost();
    if (!host || subject.workflow.registryHost !== host) {
      throw forkRegistry(subject.app.name);
    }
    return subject;
  }

  private async forget(applicationId: string): Promise<void> {
    await this.registry.revokePreviewCredential(applicationId);
    await this.workflows.delete({ applicationId });
  }

  private async render(
    app: ApplicationEntity,
    repository: PreviewRepository,
    now: RepositoryIdentity,
    { automatic = false }: PreviewWorkflowChoice,
  ) {
    const source = app.sourceConfig as GitBuildSourceConfig;
    const branch = now.defaultBranch;
    const manifest = await this.source.readManifestAtCommit(
      app.id,
      source.branch || branch,
    );
    const paths = manifest && this.source.resolveBuildPaths(manifest);
    const buildArgs = manifest?.build?.args;
    const dockerfile = paths?.dockerfile ?? source.dockerfile ?? 'Dockerfile';
    const context = paths?.context ?? source.subPath ?? '.';
    assertWorkflowValues({
      dockerfile,
      context,
      subPath: source.subPath,
      buildArgs,
    });
    const registryHost = await this.registry.currentHost();
    const imageName = registryHost
      ? fluiImageName(registryHost, previewImagesOf(app.id))
      : `ghcr.io/${now.owner.toLowerCase()}/${previewPackageOf(now.name, app.id)}`;
    const reports = !this.builds.isBackendPollingOnly();
    return {
      repository: now.fullName,
      branch,
      path: pathOf(previewWorkflowFileName(app.slug)),
      imageName,
      registryHost,
      secrets: secretsOf({ slug: app.slug, registryHost }),
      workflowYaml: previewWorkflow({
        appSlug: app.slug,
        applicationId: app.id,
        stackId: app.stackId,
        repositoryId: now.id,
        reportUrl: `${this.config.get<string>('WEBHOOK_BASE_URL') ?? ''}/api/v1/webhooks/github-previews`,
        imageName,
        registryHost,
        dockerfile,
        context,
        subPath: source.subPath,
        buildArgs,
        automatic,
        reports,
      }),
      forksYaml: registryHost
        ? forkWorkflow({
            appSlug: app.slug,
            repositoryId: now.id,
            imageName: fluiImageName(registryHost, forkImagesOf(app.id)),
            registryHost,
            dockerfile,
            context,
            buildArgs,
          })
        : null,
    };
  }
}

const pathOf = (file: string) => `.github/workflows/${file}`;

function secretsOf({
  slug,
  registryHost,
}: Pick<PreviewWorkflowEntity, 'slug' | 'registryHost'>): string[] {
  const { username, password } = previewSecretNames(slug);
  return [
    previewKeySecretName(slug),
    ...(registryHost ? [username, password] : []),
  ];
}

/** The one previews were set up in, if they were, and still where it was connected. */
function sameRepository(
  known: PreviewWorkflowEntity | null,
  connected: PreviewRepository,
  now: RepositoryIdentity,
): boolean {
  return (
    (!known || known.githubRepositoryId === now.id) &&
    connected.owner.toLowerCase() === now.owner.toLowerCase()
  );
}
