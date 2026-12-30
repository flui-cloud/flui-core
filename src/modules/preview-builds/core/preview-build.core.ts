import {
  previewRunTitle,
  previewWorkflowFileName,
} from './preview-workflow.core';
import { forkWorkflowFileName } from './fork-workflow.core';

export enum PreviewBuildStatus {
  /** Recorded, and GitHub has not started it yet. */
  REQUESTED = 'requested',
  BUILDING = 'building',
  READY = 'ready',
  FAILED = 'failed',
  /** It was ready, and its image is no longer kept. */
  EXPIRED = 'expired',
}

export const UNDERWAY = [
  PreviewBuildStatus.REQUESTED,
  PreviewBuildStatus.BUILDING,
];

/** What GitHub says of a pull request, without anything a person writes in it. */
export interface PullRequestFacts {
  number: number;
  open: boolean;
  headSha: string;
  headBranch: string;
  /** The branch it would be merged into. */
  baseBranch?: string;
  /** Its commits come from another repository, or from one that is gone. */
  fork: boolean;
  /** What GitHub calls the repository its commits come from. Null when that is gone. */
  headRepositoryId: string | null;
  openedAt: Date;
  /** Null while it is open. Merging closes it. */
  closedAt?: Date | null;
}

/** What GitHub says of a run. */
export interface PreviewRun {
  id: string;
  url: string;
  path: string;
  event: string;
  title: string;
  headBranch: string | null;
  headSha: string;
  fork: boolean;
  headRepositoryId: string | null;
  /** GitHub leaves this empty for one of a fork. */
  pullRequests: number[];
  /** Of its last attempt. */
  startedAt: Date;
  completed: boolean;
  conclusion: string | null;
}

/**
 * Whether what was built from this commit still stands for the pull request.
 * A push, a force-push or closing it takes that away.
 */
export function isStillHead(
  { commitSha, fork }: { commitSha: string; fork: boolean },
  pullRequest: PullRequestFacts,
): boolean {
  return (
    pullRequest.open &&
    pullRequest.fork === fork &&
    pullRequest.headSha === commitSha
  );
}

/**
 * Whether a run is the one that builds this. One that was asked for has to run
 * the file of the default branch, so nobody can answer for it from a branch of
 * their own; one a pull request started has to be on its very commit.
 */
export function isRunOf(
  build: {
    id?: string;
    commitSha: string;
    pullRequest: number | null;
    fork?: boolean;
  },
  run: PreviewRun,
  workflow: { slug: string; branch: string },
): boolean {
  if (!isRunOfFile(run, fileFor(build, workflow.slug)) || run.fork) {
    return false;
  }
  if (run.event === 'workflow_dispatch') {
    return (
      !!build.id &&
      run.headBranch === workflow.branch &&
      run.title === previewRunTitle(build.id)
    );
  }
  return (
    run.event === 'pull_request' &&
    !build.fork &&
    build.pullRequest !== null &&
    run.headSha === build.commitSha &&
    run.pullRequests.includes(build.pullRequest)
  );
}

export const fileFor = ({ fork }: { fork?: boolean }, slug: string): string =>
  fork ? forkWorkflowFileName(slug) : previewWorkflowFileName(slug);

const isRunOfFile = (run: PreviewRun, file: string): boolean =>
  run.path.split('@')[0] === `.github/workflows/${file}`;

/**
 * Whether a run is the one that built a pull request of another repository.
 * GitHub says which commit of which repository it ran for; the file it ran may
 * be theirs, so what it left is only ever data.
 */
export function isForkRunOf(
  { fork, headSha, headRepositoryId }: PullRequestFacts,
  run: PreviewRun,
  slug: string,
): boolean {
  return (
    fork &&
    !!headRepositoryId &&
    run.fork &&
    run.event === 'pull_request' &&
    run.headSha === headSha &&
    run.headRepositoryId === headRepositoryId &&
    isRunOfFile(run, forkWorkflowFileName(slug))
  );
}

/**
 * Whether a change to these files is one to this application: the same rule the
 * builds of its releases go by. One without a folder of its own is the whole repository.
 */
export function isBuiltFrom(
  files: string[],
  { subPath, dockerfile }: { subPath?: string; dockerfile?: string },
): boolean {
  const folder = subPath?.replace(/^\.?\/+|(?<!\/)\/+$/g, '');
  if (!folder || folder === '.') return files.length > 0;
  const recipe = dockerfile?.replace(/^\.?\/+/, '');
  return files.some((f) => f.startsWith(`${folder}/`) || f === recipe);
}
