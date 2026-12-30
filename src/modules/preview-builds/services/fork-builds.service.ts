import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, MoreThan, Repository } from 'typeorm';
import { forkImagesOf } from '../../flui-registry/registry-image';
import { FluiRegistryClientService } from '../../flui-registry/services/flui-registry-client.service';
import { FluiRegistryPublisherService } from '../../flui-registry/services/flui-registry-publisher.service';
import { StackEntity } from '../../stacks/entities/stack.entity';
import {
  FORK_ARTIFACT,
  MOST_ARCHIVE_BYTES,
  forkImageTag,
} from '../core/fork-workflow.core';
import {
  PreviewBuildStatus,
  UNDERWAY,
  fileFor,
  isForkRunOf,
} from '../core/preview-build.core';
import { PreviewBuildEntity } from '../entities/preview-build.entity';
import {
  forkNotBuilt,
  forkRefused,
  forkRegistry,
  forkWaiting,
  pullRequestClosed,
  workflowMissing,
} from '../preview-errors';
import { PreviewGithubService } from './preview-github.service';
import { PreviewSubject } from './preview-workflows.service';

/** In a day, so that whoever opens or pushes to pull requests does not decide how much is published. */
export const MOST_BUILDS_OF_ONE = 10;
export const MOST_BUILDS_OF_ALL = 30;
const DAY_MS = 24 * 60 * 60_000;

export interface ForkCommit {
  number: number;
  headSha: string;
}

/**
 * The only way in for code of another repository. Its own run on GitHub builds
 * it, with no secret, and leaves a file; this finds that file, going only by
 * what GitHub says of the pull request, the run and the file.
 */
@Injectable()
export class ForkBuildsService {
  constructor(
    @InjectRepository(StackEntity)
    private readonly stacks: Repository<StackEntity>,
    private readonly github: PreviewGithubService,
    @InjectRepository(PreviewBuildEntity)
    private readonly builds: Repository<PreviewBuildEntity>,
    private readonly registry: FluiRegistryClientService,
    private readonly publisher: FluiRegistryPublisherService,
  ) {}

  /** Throws unless an administrator allowed it for the stack, and the repository is ready for it. */
  async assertAllowed(
    { app, workflow }: PreviewSubject,
    number: number,
  ): Promise<void> {
    const stack = await this.stacks.findOne({
      where: { id: app.stackId, deletedAt: IsNull() },
    });
    if (!stack?.forkPreviews) throw forkRefused(number);
    if (!workflow.registryHost) throw forkRegistry(app.name);
    if (!workflow.forks) {
      throw workflowMissing(
        app.name,
        'its repository has no workflow for pull requests of other repositories. An administrator has to allow them for this stack once more.',
      );
    }
  }

  /** What GitHub calls the file with the image of this commit. Throws while there is none, and when there will be none. */
  async artifactFor(
    { app, repository }: PreviewSubject,
    { number, headSha }: ForkCommit,
  ): Promise<string> {
    const facts = await this.github.pullRequest(repository, number);
    if (!facts?.open) throw pullRequestClosed(number);
    if (!facts.fork || facts.headSha !== headSha) {
      throw forkWaiting(
        `Pull request #${number} changed meanwhile. Flui goes on with its last commit.`,
      );
    }
    const runs = await this.github.runsFor(
      repository,
      fileFor({ fork: true }, app.slug),
      { commitSha: headSha },
    );
    const run = runs.find((r) => isForkRunOf(facts, r, app.slug));
    const commit = headSha.slice(0, 7);
    if (!run) {
      throw forkWaiting(
        `GitHub has not built ${commit} of ${app.name} yet. It does not when the pull request has conflicts, when its branch is older than the workflow for forks, or when the repository is private and "Run workflows from fork pull requests" is off in its Actions settings.`,
      );
    }
    if (run.conclusion === 'action_required') {
      throw forkWaiting(
        `GitHub waits for somebody who can write in ${repository.repositoryFullName} to approve the build of ${commit}. See ${run.url}`,
      );
    }
    if (!run.completed) {
      throw forkWaiting(`GitHub is building ${commit} of ${app.name}.`);
    }
    if (run.conclusion !== 'success') {
      throw forkNotBuilt(
        `${app.name} could not be built from ${commit}: the build ended as "${run.conclusion}". See ${run.url}`,
      );
    }
    const artifact = await this.github.artifactOf(
      repository,
      run,
      FORK_ARTIFACT,
    );
    if (!artifact) {
      throw forkNotBuilt(
        `The build of ${commit} of ${app.name} left no image, or GitHub no longer has it: it keeps one for a day. Run it again there, then ask for this pull request again: ${run.url}`,
      );
    }
    if (artifact.bytes > MOST_ARCHIVE_BYTES) {
      throw forkNotBuilt(
        `The image of ${app.name} at ${commit} is too large for a pull request of another repository.`,
      );
    }
    return artifact.id;
  }

  /**
   * Throws while publishing one more would take more than forks may have on
   * the registry. Each one going on is counted at the most it may be: its size
   * is only known once it is there.
   */
  async assertRoom(applicationId: string, number: number): Promise<void> {
    const today = await this.builds.find({
      where: {
        applicationId,
        fork: true,
        createdAt: MoreThan(new Date(Date.now() - DAY_MS)),
      },
      select: { id: true, pullRequest: true },
    });
    if (
      today.filter((b) => b.pullRequest === number).length >= MOST_BUILDS_OF_ONE
    ) {
      throw forkWaiting(
        `Flui published ${MOST_BUILDS_OF_ONE} builds of pull request #${number} in a day, which is the most for one of another repository. It goes on with its last commit later.`,
      );
    }
    if (today.length >= MOST_BUILDS_OF_ALL) {
      throw forkWaiting(
        `Flui published ${MOST_BUILDS_OF_ALL} builds of pull requests of other repositories in a day, which is the most for one application. It goes on later.`,
      );
    }
    const all = await this.builds.find({
      where: { fork: true },
      select: { id: true, applicationId: true, status: true },
    });
    let taken =
      (all.filter((b) => UNDERWAY.includes(b.status)).length + 1) *
      MOST_ARCHIVE_BYTES;
    for (const id of new Set(all.map((b) => b.applicationId))) {
      taken += await this.registry.repositorySizeBytes(forkImagesOf(id));
    }
    if (taken > this.publisher.forkQuotaBytes) {
      throw forkWaiting(
        'The images of pull requests of other repositories take all the room they may have in the registry of Flui. It goes on once older ones are gone, a day after they were last used.',
      );
    }
  }

  /** Lets go of the images nobody was handed for a day: every instance has a copy of its own. */
  async tidy(): Promise<number> {
    const since = new Date(Date.now() - DAY_MS);
    const all = await this.builds.find({ where: { fork: true } });
    let removed = 0;
    for (const applicationId of new Set(all.map((b) => b.applicationId))) {
      const own = all.filter((b) => b.applicationId === applicationId);
      const kept = new Set(
        own
          .filter(
            (b) =>
              UNDERWAY.includes(b.status) ||
              b.createdAt > since ||
              (b.usedAt && b.usedAt > since),
          )
          .map((b) => forkImageTag(b.pullRequest, b.commitSha)),
      );
      const images = forkImagesOf(applicationId);
      for (const { digest, tags } of await this.registry.listVersions(images)) {
        if (tags.some((tag) => kept.has(tag))) continue;
        const gone = own.filter((b) => b.imageDigest === digest);
        await this.builds.update(
          {
            id: In(gone.map((b) => b.id)),
            status: PreviewBuildStatus.READY,
          },
          { status: PreviewBuildStatus.EXPIRED },
        );
        await this.registry.deleteDigest(images, digest);
        removed++;
      }
    }
    return removed;
  }
}
