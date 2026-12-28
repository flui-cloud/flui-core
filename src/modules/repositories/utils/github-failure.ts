const LONGEST_WAIT_MS = 2 * 60 * 60 * 1000;
const UNNAMED_WAIT_MS = 60 * 1000;

interface GithubError {
  status?: number;
  message?: string;
  response?: { headers?: Record<string, string | number | undefined> };
}

export interface GithubFailure {
  /** In words for whoever owns the application. */
  reason: string;
  /** When GitHub wants to hear from this account again, if it said so. */
  waitUntil: number | null;
}

/** What it means that GitHub refused, or did not answer, about a repository. */
export function githubFailure(
  err: unknown,
  repository: string,
  now = Date.now(),
): GithubFailure {
  const error = (err ?? {}) as GithubError;
  const waitUntil = waitAskedFor(error, now);
  return {
    waitUntil,
    reason: waitUntil ? waitReason(waitUntil) : reasonOf(error, repository),
  };
}

export function waitReason(until: number): string {
  return `GitHub asked Flui to wait until ${new Date(until).toISOString().slice(0, 16).replace('T', ' ')} UTC before asking again.`;
}

function reasonOf(error: GithubError, repository: string): string {
  switch (error.status) {
    case 401:
      return `GitHub no longer accepts the connection Flui uses for ${repository}. Connect GitHub again.`;
    case 403:
      return `GitHub does not let Flui read the builds of ${repository}. Check what the GitHub connection is allowed to do.`;
    case 404:
      return `Flui can no longer see ${repository} on GitHub: it was moved, deleted, or taken out of the GitHub connection.`;
    default:
      return `GitHub did not answer (${error.message ?? 'no reason given'}).`;
  }
}

function waitAskedFor(error: GithubError, now: number): number | null {
  if (error.status !== 403 && error.status !== 429) return null;
  const headers = error.response?.headers ?? {};
  const seconds = Number(headers['retry-after']);
  if (seconds > 0) return atMost(now + seconds * 1000, now);
  const reset = Number(headers['x-ratelimit-reset']) * 1000;
  if (String(headers['x-ratelimit-remaining']) === '0' && reset > now) {
    return atMost(reset, now);
  }
  const limited =
    error.status === 429 || /rate limit/i.test(error.message ?? '');
  return limited ? now + UNNAMED_WAIT_MS : null;
}

function atMost(until: number, now: number): number {
  return Math.min(until, now + LONGEST_WAIT_MS);
}
