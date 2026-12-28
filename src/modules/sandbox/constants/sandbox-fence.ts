/**
 * What a sandbox guest may call. Everything absent from this list is refused —
 * the fence is an allowlist, not a list of holes to plug, because the surface it
 * guards is 588 routes of which 248 carry no authorization of their own.
 *
 * It is enforced on the route, never in the interface: hiding a button stops a
 * person, not an agent holding the guest's own credential. The same list is
 * served to the guest as "what is disabled here, and why" — see
 * `sandbox-areas.ts`, which must be kept saying what these rules do.
 *
 * The rules themselves are in three files, split by the promise they make:
 * what is the guest's own, what is shown to them for real, and what is answered
 * from the example world. This file only assembles them and answers questions
 * about them; the order it assembles them in carries no meaning, and there is a
 * test that keeps it that way — no path may be matched by two rules that grant
 * different levels.
 */
import {
  HttpVerb,
  SandboxAllowRule,
  SandboxLevel,
  LEVEL_FOR,
  SandboxCaller,
  guestLevelOf,
  routeMatches,
} from './sandbox-fence-core';
import { SANDBOX_ALLOW_OWN } from './sandbox-fence-own';
import { SANDBOX_ALLOW_SHOWN } from './sandbox-fence-shown';
import { SANDBOX_ALLOW_EXAMPLE } from './sandbox-fence-example';
import { isSandboxRefused } from './sandbox-fence-refused';
import { INSTALL_FLUI_URL } from './sandbox-visitor';

export type {
  HttpVerb,
  SandboxAllowRule,
  SandboxCaller,
  SandboxLevel,
} from './sandbox-fence-core';
export { guestLevelOf, routeMatches } from './sandbox-fence-core';
export type { SandboxArea } from './sandbox-areas';
export { SANDBOX_AREAS } from './sandbox-areas';

export const SANDBOX_ALLOWLIST: SandboxAllowRule[] = [
  ...SANDBOX_ALLOW_OWN,
  ...SANDBOX_ALLOW_SHOWN,
  ...SANDBOX_ALLOW_EXAMPLE,
];

const matching = (verb: string, path: string, route: boolean) =>
  SANDBOX_ALLOWLIST.filter(
    (rule) =>
      rule.verbs.includes(verb.toUpperCase() as HttpVerb) &&
      routeMatches(rule.pattern, path, route),
  );

/** `route`: the path is the matched route pattern, so `:param` matches parameters only. */
export function isSandboxAllowed(
  verb: string,
  path: string,
  route = false,
): boolean {
  return matching(verb, path, route).length > 0;
}

/**
 * The level the caller gets on a route, for the declaration on the response.
 * A visitor's level is the one each rule states.
 */
export function sandboxLevelOf(
  verb: string,
  path: string,
  route = false,
  caller: SandboxCaller = 'visitor',
): SandboxLevel {
  if (isSandboxRefused(verb, path, route)) return 'closed';
  const rule = matching(verb, path, route)[0];
  return rule ? LEVEL_FOR[caller](rule) : 'closed';
}

/** Whether a visitor who has not signed in may make this write: a rule admitting it says so. */
export function isVisitorWritable(
  verb: string,
  path: string,
  route = false,
): boolean {
  return matching(verb, path, route).some((rule) => rule.visitor === true);
}

/**
 * Whether this path belongs to a section a signed-in guest is told is not in
 * the trial, whatever the verb: a write there gets the same answer as a read.
 */
export function isNotInTrialArea(path: string, route = false): boolean {
  return SANDBOX_ALLOWLIST.some(
    (rule) =>
      guestLevelOf(rule) === 'not-in-trial' &&
      routeMatches(rule.pattern, path, route),
  );
}

/**
 * Whether this path belongs to an area a guest is shown read-only.
 *
 * Used to answer a write there with the section's own wording rather than the
 * blanket "this is disabled in the sandbox", which contradicts the section open
 * in front of the person reading it.
 */
export function isReadOnlyArea(path: string, route = false): boolean {
  return SANDBOX_ALLOW_SHOWN.some((rule) =>
    routeMatches(rule.pattern, path, route),
  );
}

export const SANDBOX_READ_ONLY_WRITE_CODE = 'SANDBOX_READ_ONLY';

/**
 * The blanket refusal, said to a person instead of to a client.
 *
 * The two messages below it were already rewritten for a reader; this one still
 * pointed at `GET /sandbox/limits`, which is an API route being read out to a
 * visitor on a screen. A refusal that tells somebody to go and call an endpoint
 * reads as a fault in the product, which is the whole thing this wording is for.
 */
export const SANDBOX_FORBIDDEN_MESSAGE =
  'This part of Flui is not included in the trial. Your own applications and databases are real and yours to change.';

export const SANDBOX_READ_ONLY_WRITE_MESSAGE =
  'You can look at this section here, but not change it. Your own applications and databases are real and yours to change.';

export const SANDBOX_NOT_IN_TRIAL_CODE = 'SANDBOX_NOT_IN_TRIAL';

/**
 * Said to a signed-in guest about a part of Flui that runs the installation
 * itself, shared with other guests. Not an error and not a fault: a limit of
 * the trial, with the way past it.
 */
export const SANDBOX_NOT_IN_TRIAL_MESSAGE = `Not available in the free trial: this part of Flui runs the installation itself, which other guests share. Your own applications and databases are yours to use. To have all of it, install Flui on your own server: ${INSTALL_FLUI_URL}`;
