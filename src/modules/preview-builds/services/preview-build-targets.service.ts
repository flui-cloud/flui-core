import { Injectable } from '@nestjs/common';
import { isBranchName } from '../../stacks/core/copy-versions.core';
import type {
  PreviewBuildRequest,
  PreviewBuildTarget,
} from '../core/preview-build-view.core';
import { PreviewBuildEntity } from '../entities/preview-build.entity';
import { versionUnknown } from '../preview-errors';
import { PreviewGithubService } from './preview-github.service';
import type { PreviewSubject } from './preview-workflows.service';

const COMMIT = /^[0-9a-f]{7,40}$/i;
const PULL_REQUEST = /^#?([1-9]\d{0,8})$/;

/** Which commit of the repository is meant, and that it is one of its own. */
@Injectable()
export class PreviewBuildTargetsService {
  constructor(private readonly github: PreviewGithubService) {}

  async targetOf(
    { app, repository, workflow }: PreviewSubject,
    { from, ref, branch }: PreviewBuildRequest,
  ): Promise<PreviewBuildTarget> {
    const { repositoryFullName } = repository;
    if (from === 'pull_request') {
      const number = Number(PULL_REQUEST.exec(ref)?.[1] ?? 0);
      const found =
        number && (await this.github.pullRequest(repository, number));
      if (!found) {
        throw versionUnknown(
          `${repositoryFullName} has no pull request "${ref}".`,
        );
      }
      return {
        commitSha: found.headSha,
        // Theirs, which says nothing of a branch here.
        branch: found.fork ? null : found.headBranch,
        pullRequest: number,
        fork: found.fork,
      };
    }
    if (from === 'branch') {
      const head =
        isBranchName(ref) && (await this.github.branchHead(repository, ref));
      if (!head) {
        throw versionUnknown(`${repositoryFullName} has no branch "${ref}".`);
      }
      return { commitSha: head, branch: ref, pullRequest: null, fork: false };
    }
    const on = branch ?? workflow.branch;
    const own =
      COMMIT.test(ref) &&
      isBranchName(on) &&
      (await this.github.ownCommit(repository, ref.toLowerCase(), on));
    if (!own) {
      throw versionUnknown(
        `Flui could not find commit "${ref}" on ${on} or at the end of another branch of ${repositoryFullName}. If it is on another branch, name it; ${app.name} is only built from its own repository.`,
      );
    }
    return { commitSha: own, branch: on, pullRequest: null, fork: false };
  }

  async assertOwn(
    { repository, workflow }: PreviewSubject,
    { commitSha, branch }: PreviewBuildEntity,
  ): Promise<void> {
    const own = await this.github.ownCommit(
      repository,
      commitSha,
      branch ?? workflow.branch,
    );
    if (own) return;
    throw versionUnknown(
      `Commit ${commitSha.slice(0, 7)} is no longer on a branch of ${repository.repositoryFullName}.`,
    );
  }
}
