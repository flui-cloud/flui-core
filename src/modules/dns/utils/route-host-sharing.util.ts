import { stripTrailingSlashes } from '../../../common/utils/url.util';
import { sameSpace } from '../../stacks/core/stack-instance-names.core';

/** `/`, `/api` — the form the gateway compiles a route's path to. */
export function normalizeRoutePath(path: string | null | undefined): string {
  if (!path || path === '/') return '/';
  const withSlash = path.startsWith('/') ? path : `/${path}`;
  return stripTrailingSlashes(withSlash) || '/';
}

interface Owner {
  projectId?: string | null;
  userId?: string | null;
  stackInstanceId?: string | null;
}

/**
 * Whether two applications may answer on the same host.
 *
 * A host is the project's: its routes are one site with several parts. An
 * application outside any project shares only with its owner's other
 * applications outside any project — otherwise any user could graft a path
 * onto a host somebody else published. A temporary instance shares only within
 * itself: a path on a permanent host would receive its visitors and cookies.
 */
export function mayShareHost(a: Owner, b: Owner): boolean {
  if (!sameSpace(a, b)) return false;
  if (a.projectId || b.projectId) return a.projectId === b.projectId;
  return !!a.userId && a.userId === b.userId;
}
