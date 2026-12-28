import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Like, Repository } from 'typeorm';
import { repositoryOf } from '../../../common/utils/image-repository';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { FluiRegistryPublisherService } from '../../flui-registry/services/flui-registry-publisher.service';
import {
  GitHubWorkflowService,
  WorkflowDelivery,
} from '../../repositories/services/github-workflow.service';
import { forkWorkflowFileName } from '../core/fork-workflow.core';
import { PreviewBuildStatus } from '../core/preview-build.core';
import { previewWorkflowFileName } from '../core/preview-workflow.core';
import {
  REMOVAL,
  pathOf,
  sameRepository,
  secretsOf,
} from '../core/preview-workflow-files.core';
import { PreviewBuildEntity } from '../entities/preview-build.entity';
import { PreviewWorkflowEntity } from '../entities/preview-workflow.entity';
import { PreviewGithubService } from './preview-github.service';
import { PreviewedApplicationsService } from './previewed-applications.service';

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

/** Takes away what previews put in a repository, or says what stays there for a person to look at. */
@Injectable()
export class PreviewWorkflowRemovalService {
  constructor(
    @InjectRepository(PreviewWorkflowEntity)
    private readonly workflows: Repository<PreviewWorkflowEntity>,
    @InjectRepository(PreviewBuildEntity)
    private readonly previews: Repository<PreviewBuildEntity>,
    private readonly applications: ApplicationsRepository,
    private readonly previewed: PreviewedApplicationsService,
    private readonly registry: FluiRegistryPublisherService,
    private readonly github: PreviewGithubService,
    private readonly commits: GitHubWorkflowService,
  ) {}

  /**
   * The file first, so nothing runs without its secrets. Nothing is ever deleted
   * from a repository that is not the same one.
   */
  async takeAway(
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
    const linked = await this.previewed.linkedTo(app);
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

  private async forget(applicationId: string): Promise<void> {
    await this.registry.revokePreviewCredential(applicationId);
    await this.workflows.delete({ applicationId });
  }
}
