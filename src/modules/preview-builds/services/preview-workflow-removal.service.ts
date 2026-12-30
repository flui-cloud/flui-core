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
  FAREWELL,
  REMOVAL,
  hasLeft,
  pathOf,
  sameRepository,
  secretsOf,
} from '../core/preview-workflow-files.core';
import { PreviewBuildEntity } from '../entities/preview-build.entity';
import { PreviewWorkflowEntity } from '../entities/preview-workflow.entity';
import type { PreviewRepository, RepositoryIdentity } from './github-asking';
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

interface Reached {
  known: PreviewWorkflowEntity;
  now?: RepositoryIdentity;
  repository?: PreviewRepository;
}

interface FilesOnBranch {
  branch: string;
  files: string[];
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
    what: 'all' | 'forks' = 'all',
  ): Promise<RemovedPreviewWorkflow> {
    const reached = await this.reach(applicationId);
    if (!reached) return { removed: true, left: null };
    if (what === 'forks' && !reached.known.forks) {
      return { removed: true, left: null };
    }
    if (!reached.repository) return this.forgetHere(applicationId, what);
    return this.inTurn(applicationId, reached.repository, async (known) =>
      this.clear(known, reached, { delivery, what, proposal: REMOVAL }),
    );
  }

  /**
   * The same for one that left, asked by nobody: it goes on only while it is
   * still away, and forgets nothing of a repository it cannot reach.
   * `merged` only does what is left to do once the files are gone.
   */
  async takeAwayLeft(
    applicationId: string,
    delivery: WorkflowDelivery | 'merged',
  ): Promise<RemovedPreviewWorkflow> {
    const reached = await this.reach(applicationId);
    if (!reached) return { removed: true, left: null };
    if (!reached.repository) return { removed: false, left: null };
    return this.inTurn(applicationId, reached.repository, async (known) => {
      const app = await this.applications.findEvenDeleted(applicationId);
      if (app && !hasLeft(app, known)) return { removed: false, left: null };
      return this.clear(known, reached, {
        delivery,
        what: 'all',
        proposal: FAREWELL,
      });
    });
  }

  /** For one that is in use again: merging it would end its previews. */
  async withdrawRemoval(applicationId: string): Promise<void> {
    const reached = await this.reach(applicationId);
    if (!reached?.repository) return;
    const main = pathOf(previewWorkflowFileName(reached.known.slug));
    const open = await this.github.proposals(
      reached.repository,
      'remove',
      (files) => files.includes(main),
    );
    for (const pullRequest of open) {
      if (!(await this.github.withdraw(reached.repository, pullRequest))) {
        throw new Error(
          `GitHub does not let Flui close pull request #${pullRequest.number}.`,
        );
      }
    }
  }

  /** Null without previews; no repository when it is out of reach or another one now. */
  private async reach(applicationId: string): Promise<Reached | null> {
    const app = await this.applications.findEvenDeleted(applicationId);
    if (!app) throw new NotFoundException('Application not found');
    const known = await this.workflows.findOne({ where: { applicationId } });
    if (!known) return null;
    const linked = await this.previewed.linkedTo(app);
    if (!linked) return { known };
    const now = await this.github.identify(linked);
    if (!sameRepository(known, linked, now)) return { known };
    return {
      known,
      now,
      repository: { ...linked, githubId: known.githubRepositoryId },
    };
  }

  /** What was known before the turn came may have changed while waiting for it. */
  private inTurn(
    applicationId: string,
    { repositoryFullName }: PreviewRepository,
    work: (known: PreviewWorkflowEntity) => Promise<RemovedPreviewWorkflow>,
  ): Promise<RemovedPreviewWorkflow> {
    return this.applications.withRepositorySecrets(
      repositoryFullName,
      async () => {
        const known = await this.workflows.findOne({
          where: { applicationId },
        });
        return known ? work(known) : { removed: true, left: null };
      },
    );
  }

  private async clear(
    known: PreviewWorkflowEntity,
    { repository, now }: Reached,
    {
      delivery,
      what,
      proposal,
    }: {
      delivery: WorkflowDelivery | 'merged';
      what: 'all' | 'forks';
      proposal: typeof REMOVAL;
    },
  ): Promise<RemovedPreviewWorkflow> {
    const { applicationId } = known;
    const main = previewWorkflowFileName(known.slug);
    const forks = forkWorkflowFileName(known.slug);
    const there = await this.whereIs(repository, known, now, [
      ...(what === 'all' ? [main] : []),
      ...(known.forks ? [forks] : []),
    ]);
    if (there.length && delivery === 'merged') {
      return { removed: false, left: null };
    }
    if (there.length && delivery === 'pull-request') {
      return {
        removed: false,
        pullRequestUrl: await this.propose(repository, now, there, proposal, [
          main,
          forks,
        ]),
        left: null,
      };
    }
    for (const place of there) {
      await this.commit(repository, now, place, 'push', proposal);
    }
    await this.withdrawSetup(repository, pathOf(main), pathOf(forks), what);
    if (what === 'forks') {
      await this.workflows.update({ applicationId }, { forks: false });
      return { removed: true, left: null };
    }
    for (const name of secretsOf(known)) {
      await this.github.forgetSecret(repository, name);
    }
    await this.forget(applicationId);
    return { removed: true, left: null };
  }

  /** The default branch may be another one now, or have another name. */
  private async whereIs(
    repository: PreviewRepository,
    { branch: before }: PreviewWorkflowEntity,
    { defaultBranch }: RepositoryIdentity,
    files: string[],
  ): Promise<FilesOnBranch[]> {
    const branches = [defaultBranch];
    if (
      before !== defaultBranch &&
      (await this.github.branchHead(repository, before))
    ) {
      branches.push(before);
    }
    const found: FilesOnBranch[] = [];
    for (const branch of branches) {
      const there: string[] = [];
      for (const file of files) {
        if (await this.github.hasFile(repository, pathOf(file), branch)) {
          there.push(file);
        }
      }
      if (there.length) found.push({ branch, files: there });
    }
    return found;
  }

  /** One that is open already is that very proposal. */
  private async propose(
    repository: PreviewRepository,
    now: RepositoryIdentity,
    there: FilesOnBranch[],
    proposal: typeof REMOVAL,
    own: string[],
  ): Promise<string> {
    const urls: string[] = [];
    for (const place of there) {
      const [open] = await this.github.proposals(
        repository,
        'remove',
        (files, base) =>
          base === place.branch &&
          own.every(
            (f) => files.includes(pathOf(f)) === place.files.includes(f),
          ),
      );
      if (open) {
        urls.push(`https://github.com/${now.fullName}/pull/${open.number}`);
        continue;
      }
      const { pullRequestUrl } = await this.commit(
        repository,
        now,
        place,
        'pull-request',
        proposal,
      );
      urls.push(pullRequestUrl);
    }
    return urls[0];
  }

  private commit(
    { userId }: PreviewRepository,
    { owner, name }: RepositoryIdentity,
    { branch, files: [first, ...others] }: FilesOnBranch,
    delivery: WorkflowDelivery,
    proposal: typeof REMOVAL,
  ) {
    return this.commits.commitWorkflowOnly(userId, owner, name, branch, null, {
      workflowFileName: first,
      ...(others.length
        ? { others: Object.fromEntries(others.map((f) => [f, null])) }
        : {}),
      delivery,
      message: `chore: remove Flui preview workflow${delivery === 'push' ? '\n\n[skip ci]' : ''}`,
      proposal,
    });
  }

  /** A proposal to add what was just taken away would bring it back, without its secrets. */
  private async withdrawSetup(
    repository: PreviewRepository,
    main: string,
    forks: string,
    what: 'all' | 'forks',
  ): Promise<void> {
    const open = await this.github.proposals(repository, 'add', (files) =>
      what === 'all'
        ? files.includes(main) || files.includes(forks)
        : files.includes(forks) && !files.includes(main),
    );
    for (const pullRequest of open) {
      await this.github.withdraw(repository, pullRequest);
    }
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

  /** Ends previews of one that left, and says what may stay in its repository. Null when it came back. */
  async letGo(applicationId: string): Promise<PreviewLeftovers | null> {
    const app = await this.applications.findEvenDeleted(applicationId);
    const known = await this.workflows.findOne({ where: { applicationId } });
    if (!known || (app && !hasLeft(app, known))) return null;
    return (await this.forgetHere(applicationId, 'all')).left;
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
