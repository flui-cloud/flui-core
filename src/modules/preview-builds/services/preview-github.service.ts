import { Injectable } from '@nestjs/common';
import {
  FoundManifest,
  foundManifest,
  manifestPaths,
} from '../../applications/utils/own-manifest.util';
import { GitHubTokenResolverService } from '../../repositories/services/github-token-resolver.service';
import { GithubRun, factsOf, runOf } from '../core/github-facts.core';
import { PreviewRun, PullRequestFacts } from '../core/preview-build.core';
import { isProposalTo, previewRunTitle } from '../core/preview-workflow.core';
import {
  Octokit,
  PAGE,
  Place,
  PreviewRepository,
  RepositoryIdentity,
  ask,
  askOrNull,
  identityOf,
  pages,
  write,
} from './github-asking';

export type { PreviewRepository, RepositoryIdentity } from './github-asking';

const RUNS_READ = 50;
/** One for each attempt of a run. */
const ARTIFACTS_READ = 100;
const MOST_PULL_REQUESTS = 1000;
/** Who can write in a repository: without a GitHub App, Flui comments as one of them. */
const WRITERS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const MOST_COMMENTS = 1000;
/** As many as GitHub ever lists for one. */
const MOST_FILES = 3000;

/**
 * What preview builds ask of GitHub. Null is GitHub saying it has no such
 * thing; not getting an answer throws `GithubUnansweredError`.
 */
@Injectable()
export class PreviewGithubService {
  constructor(private readonly tokens: GitHubTokenResolverService) {}

  /** Who the repository is now. GitHub follows a new name, and says so. */
  identify(repository: PreviewRepository): Promise<RepositoryIdentity> {
    return ask(this.tokens, repository, identityOf);
  }

  pullRequest(
    repository: PreviewRepository,
    number: number,
  ): Promise<PullRequestFacts | null> {
    return askOrNull(this.tokens, repository, async (github, place) => {
      const { data } = await github.pulls.get({
        ...place,
        pull_number: number,
      });
      return factsOf(data);
    });
  }

  /** Those open now, newest first. */
  openPullRequests(repository: PreviewRepository): Promise<PullRequestFacts[]> {
    return ask(this.tokens, repository, (github, place) =>
      pages(MOST_PULL_REQUESTS, async (page) => {
        const { data } = await github.pulls.list({
          ...place,
          state: 'open',
          sort: 'created',
          direction: 'desc',
          per_page: PAGE,
          page,
        });
        return data.map(factsOf);
      }),
    );
  }

  /** The open ones of Flui that touch these files. Those of a fork are of somebody else. */
  async proposals(
    repository: PreviewRepository,
    what: 'add' | 'remove',
    touches: (files: string[], baseBranch?: string) => boolean,
  ): Promise<PullRequestFacts[]> {
    const ours: PullRequestFacts[] = [];
    for (const pullRequest of await this.openPullRequests(repository)) {
      if (pullRequest.fork || !isProposalTo(what, pullRequest.headBranch)) {
        continue;
      }
      const files = await this.changedFiles(repository, pullRequest.number);
      if (files && touches(files, pullRequest.baseBranch))
        ours.push(pullRequest);
    }
    return ours;
  }

  /** Closes one of Flui, or false. Its branch goes too, unless somebody added to it. */
  async withdraw(
    repository: PreviewRepository,
    { number, headBranch, headSha }: PullRequestFacts,
  ): Promise<boolean> {
    const done = await write(this.tokens, repository, async (github, place) => {
      await github.pulls.update({
        ...place,
        pull_number: number,
        state: 'closed',
      });
      if (headBranch.endsWith(`-${headSha.slice(0, 7)}`)) {
        await github.git
          .deleteRef({ ...place, ref: `heads/${headBranch}` })
          .catch(() => undefined);
      }
      return true;
    });
    return done !== 'refused';
  }

  /** What it changes, under the old name too. Null when it is more than GitHub lists. */
  changedFiles(
    repository: PreviewRepository,
    number: number,
  ): Promise<string[] | null> {
    return ask(this.tokens, repository, async (github, place) => {
      const files = await pages(MOST_FILES, async (page) => {
        const { data } = await github.pulls.listFiles({
          ...place,
          pull_number: number,
          per_page: PAGE,
          page,
        });
        return data;
      });
      return files.length < MOST_FILES
        ? files.flatMap((f) => [
            f.filename,
            ...(f.previous_filename ? [f.previous_filename] : []),
          ])
        : null;
    });
  }

  /** The flui.yaml files that may be of the application of a folder, as they are at a commit. */
  manifestsAt(
    repository: PreviewRepository,
    commit: string,
    folder: string,
  ): Promise<{ manifests: FoundManifest[]; partly: boolean }> {
    return ask(this.tokens, repository, async (github, place) => {
      const { data } = await github.repos.getCommit({ ...place, ref: commit });
      const { data: tree } = await github.git.getTree({
        ...place,
        tree_sha: data.commit.tree.sha,
        recursive: '1',
      });
      const { paths, partly } = manifestPaths(tree, folder);
      const manifests = await Promise.all(
        paths.map(async (path) => {
          const { data: file } = await github.repos.getContent({
            ...place,
            path,
            ref: commit,
          });
          const { content = '' } = file as { content?: string };
          return foundManifest(
            path,
            Buffer.from(content, 'base64').toString('utf8'),
          );
        }),
      );
      return { manifests, partly };
    });
  }

  /** The first comment with `mark` in it: whoever repeats it does so after the one Flui wrote. */
  async commentWith(
    repository: PreviewRepository,
    number: number,
    mark: string,
  ): Promise<number | null> {
    const comments = await ask(this.tokens, repository, (github, place) =>
      pages(MOST_COMMENTS, async (page) => {
        const { data } = await github.issues.listComments({
          ...place,
          issue_number: number,
          per_page: PAGE,
          page,
        });
        return data;
      }),
    );
    // Anybody can copy the mark into a comment of their own.
    const ours = comments.find(
      (c) =>
        c.body?.startsWith(mark) &&
        (c.user?.type === 'Bot' || WRITERS.has(c.author_association)),
    );
    return ours?.id ?? null;
  }

  comment(
    repository: PreviewRepository,
    number: number,
    body: string,
  ): Promise<number | 'refused'> {
    return write(this.tokens, repository, async (github, place) => {
      const { data } = await github.issues.createComment({
        ...place,
        issue_number: number,
        body,
      });
      return data.id;
    });
  }

  /** `gone` when somebody deleted it. */
  async changeComment(
    repository: PreviewRepository,
    id: number,
    body: string,
  ): Promise<'changed' | 'gone' | 'refused'> {
    return write(this.tokens, repository, async (github, place) => {
      try {
        await github.issues.updateComment({ ...place, comment_id: id, body });
        return 'changed';
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
        await github.repos.get(place);
        return 'gone';
      }
    });
  }

  setStatus(
    repository: PreviewRepository,
    sha: string,
    status: {
      state: 'pending' | 'success' | 'failure';
      context: string;
      description: string;
    },
  ): Promise<'set' | 'refused'> {
    return write(this.tokens, repository, async (github, place) => {
      try {
        await github.repos.createCommitStatus({ ...place, sha, ...status });
        return 'set';
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
        // What GitHub says to an account without the permission, of a repository it does show.
        await github.repos.get(place);
        return 'refused';
      }
    });
  }

  branchHead(
    repository: PreviewRepository,
    branch: string,
  ): Promise<string | null> {
    return askOrNull(this.tokens, repository, (github, place) =>
      this.headOf(github, place, branch),
    );
  }

  /**
   * The full commit, when it is on a branch of this very repository. GitHub
   * shows the commits of every fork as if they were its own, so finding one is
   * not enough to build it. A branch is only ever read as one: a commit or a
   * `refs/pull/...` in its place would answer for a fork.
   */
  ownCommit(
    repository: PreviewRepository,
    ref: string,
    branch: string,
  ): Promise<string | null> {
    return askOrNull(this.tokens, repository, async (github, place) => {
      const head = await this.headOf(github, place, branch);
      if (!head) return null;
      if (head === ref) return head;
      const { data } = await github.repos.getCommit({ ...place, ref });
      const { sha } = data;
      // A branch or a tag may be called like the beginning of a commit.
      if (!sha.startsWith(ref)) return null;
      if (head === sha) return sha;
      const { data: ending } = await github.repos.listBranchesForHeadCommit({
        ...place,
        commit_sha: sha,
      });
      if (
        ending.length &&
        (await this.headOf(github, place, ending[0].name)) === sha
      ) {
        return sha;
      }
      const { data: compared } = await github.repos.compareCommitsWithBasehead({
        ...place,
        basehead: `${head}...${sha}`,
        per_page: 1,
      });
      return compared.status === 'behind' || compared.status === 'identical'
        ? sha
        : null;
    });
  }

  /** Whether `commit` comes after `earlier` in one history. Null when GitHub has no answer to it, or none that says it. */
  async follows(
    repository: PreviewRepository,
    commit: string,
    earlier: string,
  ): Promise<boolean | null> {
    const status = await askOrNull(
      this.tokens,
      repository,
      async (github, place) => {
        const { data } = await github.repos.compareCommitsWithBasehead({
          ...place,
          basehead: `${earlier}...${commit}`,
          per_page: 1,
        });
        return data.status;
      },
    );
    if (status === 'ahead' || status === 'identical') return true;
    // Data is thrown away on a false one, so nothing else is taken for it.
    return status === 'diverged' || status === 'behind' ? false : null;
  }

  /** Whether a branch has this file. */
  async hasFile(
    repository: PreviewRepository,
    path: string,
    branch: string,
  ): Promise<boolean> {
    const found = await askOrNull(
      this.tokens,
      repository,
      async (github, place) => {
        await github.repos.getContent({
          ...place,
          path,
          ref: `refs/heads/${branch}`,
        });
        return true;
      },
    );
    return found ?? false;
  }

  /** One that is not there is what was wanted. */
  async forgetSecret(
    repository: PreviewRepository,
    name: string,
  ): Promise<void> {
    await askOrNull(this.tokens, repository, async (github, place) => {
      await github.actions.deleteRepoSecret({ ...place, secret_name: name });
      return true;
    });
  }

  /** False when the default branch has no such workflow. */
  async start(
    repository: PreviewRepository,
    workflow: { file: string; branch: string },
    build: {
      id: string;
      commitSha: string;
      pullRequest: number | null;
      artifact?: string;
    },
  ): Promise<boolean> {
    const started = await askOrNull(
      this.tokens,
      repository,
      async (github, place) => {
        await github.actions.createWorkflowDispatch({
          ...place,
          workflow_id: workflow.file,
          ref: workflow.branch,
          inputs: {
            commit: build.commitSha,
            pull_request: build.pullRequest ? String(build.pullRequest) : '',
            request: build.id,
            ...(build.artifact ? { artifact: build.artifact } : {}),
          },
        });
        return true;
      },
    );
    return started ?? false;
  }

  run(repository: PreviewRepository, id: string): Promise<PreviewRun | null> {
    return askOrNull(this.tokens, repository, async (github, place) => {
      const { data } = await github.actions.getWorkflowRun({
        ...place,
        run_id: Number(id),
      });
      return runOf(data as GithubRun);
    });
  }

  /** What the last attempt of a run left by this name, while it is still there. */
  async artifactOf(
    repository: PreviewRepository,
    run: Pick<PreviewRun, 'id' | 'startedAt'>,
    name: string,
  ): Promise<{ id: string; bytes: number } | null> {
    const found = await askOrNull(
      this.tokens,
      repository,
      async (github, place) => {
        const { data } = await github.actions.listWorkflowRunArtifacts({
          ...place,
          run_id: Number(run.id),
          name,
          per_page: ARTIFACTS_READ,
        });
        return data.artifacts;
      },
    );
    const madeAt = (a: { created_at: string | null }) =>
      new Date(a.created_at ?? 0).getTime();
    const [artifact] = (found ?? [])
      .filter(
        (a) =>
          !a.expired && a.name === name && madeAt(a) >= run.startedAt.getTime(),
      )
      .sort((a, b) => madeAt(b) - madeAt(a) || b.id - a.id);
    return artifact
      ? { id: String(artifact.id), bytes: artifact.size_in_bytes }
      : null;
  }

  /** The runs that may be of this build, newest first. */
  async runsFor(
    repository: PreviewRepository,
    file: string,
    build: { id: string } | { commitSha: string },
  ): Promise<PreviewRun[]> {
    const runs = await askOrNull(
      this.tokens,
      repository,
      async (github, place) => {
        const { data } = await github.actions.listWorkflowRuns({
          ...place,
          workflow_id: file,
          per_page: RUNS_READ,
          ...('id' in build
            ? { event: 'workflow_dispatch' }
            : { event: 'pull_request', head_sha: build.commitSha }),
        });
        return (data.workflow_runs as GithubRun[]).map(runOf);
      },
    );
    if (!runs) return [];
    return 'id' in build
      ? runs.filter((run) => run.title === previewRunTitle(build.id))
      : runs;
  }

  private async headOf(
    github: Octokit,
    place: Place,
    branch: string,
  ): Promise<string | null> {
    const { data } = await github.git.getRef({
      ...place,
      ref: `heads/${branch}`,
    });
    return data.ref === `refs/heads/${branch}` && data.object.type === 'commit'
      ? data.object.sha
      : null;
  }
}
