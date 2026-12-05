/**
 * The vocabulary the fence is written in: what a rule looks like, how much of an
 * area it opens, and how a pattern is matched against a path.
 *
 * It sits on its own so the three lists of rules and the questions asked of them
 * can live in separate files without importing each other in a circle. Nothing
 * here decides anything — it is the shape the decisions are written in.
 */

export type HttpVerb = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * How much of an area a guest gets. The interface renders the level as a
 * standing label on the section — never as an error.
 *
 * A limit is a product decision, and a product decision is told in a caption. An
 * alarm in the middle of the page says something broke, and worse, it lies: a
 * visitor who reads "Databases disabled" concludes Flui cannot do databases,
 * when in their own space it can.
 */
export type SandboxLevel =
  | 'full'
  | 'read-only'
  | 'stand-in'
  | 'not-in-trial'
  | 'closed';

export interface SandboxAllowRule {
  verbs: HttpVerb[];
  /** Route pattern; `:param` matches one segment, `**` matches the rest. */
  pattern: string;
  why: string;
  /** Defaults to `full` — the guest's own things, with no difference. */
  level?: SandboxLevel;
  /**
   * A write a visitor who has not signed in may make too. Reads are always
   * theirs; every other write answers that signing in is needed.
   */
  visitor?: boolean;
  /**
   * The level a signed-in guest gets, when it is not the visitor's. A visitor
   * has nothing of their own, so the example world and the shared cluster are
   * what there is to look at; a guest has their own space, and what belongs to
   * the installation or to other guests is not in their trial.
   */
  guest?: SandboxLevel;
}

/** The example world is a visitor's; a guest is told the section is not in the trial. */
export function guestLevelOf(rule: SandboxAllowRule): SandboxLevel {
  if (rule.guest) return rule.guest;
  if (rule.level === 'stand-in') return 'not-in-trial';
  return rule.level ?? 'full';
}

/** Who is asking: a visitor without an account, or a signed-in guest. */
export type SandboxCaller = 'visitor' | 'guest';

export const LEVEL_FOR: Record<
  SandboxCaller,
  (rule: SandboxAllowRule) => SandboxLevel
> = {
  visitor: (rule) => rule.level ?? 'full',
  guest: guestLevelOf,
};

const SEGMENTS = (path: string): string[] =>
  path.split('/').filter((s) => s.length > 0);

/**
 * `:param` matches one segment, `**` matches the remainder (at least one).
 *
 * With `route` set the path is the route the request reached, as Nest declares
 * it (`/applications/:id/logs`), and `:param` in a rule then matches a
 * parameter of the route and only that: a literal segment such as
 * `/infrastructure/clusters/orphan-volumes` is a different route, not a value
 * of `:id`, and must be named by a rule of its own to be admitted.
 */
export function routeMatches(
  pattern: string,
  path: string,
  route = false,
): boolean {
  const p = SEGMENTS(pattern);
  const t = SEGMENTS(path);

  for (let i = 0; i < p.length; i++) {
    if (p[i] === '**') return t.length > i;
    if (i >= t.length) return false;
    if (p[i].startsWith(':')) {
      if (route && !t[i].startsWith(':')) return false;
      continue;
    }
    if (p[i] !== t[i]) return false;
  }
  return p.length === t.length;
}
