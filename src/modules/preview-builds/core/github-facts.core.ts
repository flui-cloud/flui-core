import { PreviewRun, PullRequestFacts } from './preview-build.core';

export interface GithubRun {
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

export function runOf(run: GithubRun): PreviewRun {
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

export function factsOf(data: {
  number: number;
  state: string;
  created_at: string;
  closed_at?: string | null;
  head: { sha: string; ref: string; repo: { id: number } | null };
  base: { ref?: string; repo: { id: number } };
}): PullRequestFacts {
  const { head, base } = data;
  return {
    number: data.number,
    open: data.state === 'open',
    headSha: head.sha,
    headBranch: head.ref,
    baseBranch: base.ref,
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
