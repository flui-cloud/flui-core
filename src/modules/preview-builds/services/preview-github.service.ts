import { HttpException, Injectable } from '@nestjs/common';
import {
  GithubUnansweredError,
  LinkedRepository,
} from '../../applications/utils/reported-runs';
import {
  FoundManifest,
  foundManifest,
  manifestPaths,
} from '../../applications/utils/own-manifest.util';
import { GitHubTokenResolverService } from '../../repositories/services/github-token-resolver.service';
import { githubFailure } from '../../repositories/utils/github-failure';
import { PreviewRun, PullRequestFacts } from '../core/preview-build.core';
import { previewRunTitle } from '../core/preview-workflow.core';
import { repositoryChanged } from '../preview-errors';

/** A repository, and the account Flui reads it with. */
export interface PreviewRepository
  extends Pick<
    LinkedRepository,
    'repositoryFullName' | 'owner' | 'repositoryName'
  > {
  userId: string;
  /** The one it has to be, once previews are set up. Another one by the same name is refused. */
  githubId?: string;
}

/** What GitHub says a repository is now. */
export interface RepositoryIdentity {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
}

type Octokit = Awaited<ReturnType<GitHubTokenResolverService['getOctokit']>>;
type Place = { owner: string; repo: string };

const RUNS_READ = 50;
/** One for each attempt of a run. */
const ARTIFACTS_READ = 100;
const PAGE = 100;
const MOST_PULL_REQUESTS = 1000;
/** Who can write in a repository: without a GitHub App, Flui comments as one of them. */
const WRITERS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const MOST_COMMENTS = 1000;
/** As many as GitHub ever lists for one. */
const MOST_FILES = 3000;

interface GithubRun {
  id: number;
  html_url: string;
  path?: string | null;
  event: string;
  display_title?: string;
  head_branch: string | null;
  head_sha: string;
  head_repository?: { id: number } | null;
  repository?: { id: number } | null;
  pull_requests?: Array<{ number: number }> | null;
  /** Of the last attempt, where `created_at` stays that of the first. */
  run_started_at?: string | null;
  created_at: string;
  status: string | null;
  conclusion: string | null;
}

/**
 * What preview builds ask of GitHub. Null is GitHub saying it has no such
 * thing; not getting an answer throws `GithubUnansweredError`.
 */
@Injectable()
export class PreviewGithubService {
  constructor(private readonly tokens: GitHubTokenResolverService) {}

  /** Who the repository is now. GitHub follows a new name, and says so. */
  identify(repository: PreviewRepository): Promise<RepositoryIdentity> {
    return this.ask(repository, (github, place) =>
      this.identityOf(github, place),
    );
  }

  pullRequest(
    repository: PreviewRepository,
    number: number,
  ): Promise<PullRequestFacts | null> {
    return this.askOrNull(repository, async (github, place) => {
      const { data } = await github.pulls.get({
        ...place,
        pull_number: number,
      });
      return factsOf(data);
    });
  }

  /** Those open now, newest first. */
  openPullRequests(repository: PreviewRepository): Promise<PullRequestFacts[]> {
    return this.ask(repository, (github, place) =>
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

  /** What it changes, under the old name too. Null when it is more than GitHub lists. */
  changedFiles(
    repository: PreviewRepository,
    number: number,
  ): Promise<string[] | null> {
    return this.ask(repository, async (github, place) => {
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
    return this.ask(repository, async (github, place) => {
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
    const comments = await this.ask(repository, (github, place) =>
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
    return this.write(repository, async (github, place) => {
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
    return this.write(repository, async (github, place) => {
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
    return this.write(repository, async (github, place) => {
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
    return this.askOrNull(repository, (github, place) =>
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
    return this.askOrNull(repository, async (github, place) => {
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
    const status = await this.askOrNull(repository, async (github, place) => {
      const { data } = await github.repos.compareCommitsWithBasehead({
        ...place,
        basehead: `${earlier}...${commit}`,
        per_page: 1,
      });
      return data.status;
    });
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
    const found = await this.askOrNull(repository, async (github, place) => {
      await github.repos.getContent({
        ...place,
        path,
        ref: `refs/heads/${branch}`,
      });
      return true;
    });
    return found ?? false;
  }

  /** One that is not there is what was wanted. */
  async forgetSecret(
    repository: PreviewRepository,
    name: string,
  ): Promise<void> {
    await this.askOrNull(repository, async (github, place) => {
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
    const started = await this.askOrNull(repository, async (github, place) => {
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
    });
    return started ?? false;
  }

  run(repository: PreviewRepository, id: string): Promise<PreviewRun | null> {
    return this.askOrNull(repository, async (github, place) => {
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
    const found = await this.askOrNull(repository, async (github, place) => {
      const { data } = await github.actions.listWorkflowRunArtifacts({
        ...place,
        run_id: Number(run.id),
        name,
        per_page: ARTIFACTS_READ,
      });
      return data.artifacts;
    });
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
    const runs = await this.askOrNull(repository, async (github, place) => {
      const { data } = await github.actions.listWorkflowRuns({
        ...place,
        workflow_id: file,
        per_page: RUNS_READ,
        ...('id' in build
          ? { event: 'workflow_dispatch' }
          : { event: 'pull_request', head_sha: build.commitSha }),
      });
      return (data.workflow_runs as GithubRun[]).map(runOf);
    });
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

  private async identityOf(
    github: Octokit,
    place: Place,
  ): Promise<RepositoryIdentity> {
    const { data } = await github.repos.get(place);
    return {
      id: String(data.id),
      owner: data.owner.login,
      name: data.name,
      fullName: data.full_name,
      defaultBranch: data.default_branch,
    };
  }

  /**
   * Where the repository is now. One that was given another name is followed;
   * under another account the images and the login are no longer good, and
   * another repository by the old name is not the one that was chosen.
   */
  private async placeOf(
    github: Octokit,
    { owner, repositoryName, repositoryFullName, githubId }: PreviewRepository,
  ): Promise<Place> {
    const place = { owner, repo: repositoryName };
    if (!githubId) return place;
    const now = await this.identityOf(github, place);
    if (now.id !== githubId) {
      throw repositoryChanged(
        repositoryFullName,
        'another repository has that name now.',
      );
    }
    if (now.owner.toLowerCase() !== owner.toLowerCase()) {
      throw repositoryChanged(
        repositoryFullName,
        `it was moved to ${now.fullName}.`,
      );
    }
    return { owner: now.owner, repo: now.name };
  }

  /** Being without the permission is an answer; being told to wait is not. */
  private write<T>(
    repository: PreviewRepository,
    change: (github: Octokit, place: Place) => Promise<T>,
  ): Promise<T | 'refused'> {
    return this.ask(repository, async (github, place) => {
      try {
        return await change(github, place);
      } catch (error) {
        const { status } = error as { status?: number };
        const { waitUntil } = githubFailure(
          error,
          repository.repositoryFullName,
        );
        if (status === 403 && !waitUntil) return 'refused';
        throw error;
      }
    });
  }

  private async askOrNull<T>(
    repository: PreviewRepository,
    question: (github: Octokit, place: Place) => Promise<T>,
  ): Promise<T | null> {
    return this.ask(repository, async (github, place) => {
      try {
        return await question(github, place);
      } catch (error) {
        const { status } = error as { status?: number };
        if (status !== 404 && status !== 422) throw error;
        // GitHub says the same of a repository it no longer shows us.
        await github.repos.get(place);
        return null;
      }
    });
  }

  private async ask<T>(
    repository: PreviewRepository,
    question: (github: Octokit, place: Place) => Promise<T>,
  ): Promise<T> {
    try {
      const github = await this.tokens.getOctokit(
        repository.userId,
        repository.owner,
      );
      return await question(github, await this.placeOf(github, repository));
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new GithubUnansweredError(
        githubFailure(error, repository.repositoryFullName).reason,
      );
    }
  }
}

function runOf(run: GithubRun): PreviewRun {
  return {
    id: String(run.id),
    url: run.html_url,
    path: run.path ?? '',
    event: run.event,
    title: run.display_title ?? '',
    headBranch: run.head_branch,
    headSha: run.head_sha,
    fork: isAnother(run.head_repository, run.repository),
    headRepositoryId: run.head_repository
      ? String(run.head_repository.id)
      : null,
    pullRequests: (run.pull_requests ?? []).map((pr) => pr.number),
    startedAt: new Date(run.run_started_at ?? run.created_at),
    completed: run.status === 'completed',
    conclusion: run.conclusion,
  };
}

function factsOf(data: {
  number: number;
  state: string;
  created_at: string;
  closed_at?: string | null;
  head: { sha: string; ref: string; repo: { id: number } | null };
  base: { repo: { id: number } };
}): PullRequestFacts {
  const { head, base } = data;
  return {
    number: data.number,
    open: data.state === 'open',
    headSha: head.sha,
    headBranch: head.ref,
    fork: isAnother(head.repo, base.repo),
    headRepositoryId: head.repo ? String(head.repo.id) : null,
    openedAt: new Date(data.created_at),
    closedAt: data.closed_at ? new Date(data.closed_at) : null,
  };
}

type Repository = { id: number } | null | undefined;

/** One that is gone is another: its commits are not to be trusted as ours. */
function isAnother(from: Repository, ours: Repository): boolean {
  if (!from) return true;
  return from.id !== ours?.id;
}

async function pages<T>(
  most: number,
  read: (page: number) => Promise<T[]>,
): Promise<T[]> {
  const all: T[] = [];
  let page = 1;
  while (all.length < most) {
    const found = await read(page);
    all.push(...found);
    if (found.length < PAGE) break;
    page++;
  }
  return all;
}
