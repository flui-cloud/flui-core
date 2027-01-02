import {
  CatalogPostInstallStep,
  CatalogSpec,
} from '../interfaces/catalog-manifest.interface';
import { stepNeeds } from './post-install-steps';

/** Kept on an install that stopped short, so that taking it up again repeats nothing. */
export interface InstallResume {
  stoppedAt: 'start' | 'step';
  /** Last steps that already ran. */
  done: string[];
  /** How many times Flui took it up again without being asked. */
  tries: number;
  /** The step that failed, when that is what stopped it. */
  step?: string;
  reason?: string;
}

/** A component that was still not ready when the wait for it ended. It may start later. */
export class DidNotStartError extends Error {}

export class LastStepFailedError extends Error {
  constructor(
    readonly step: string,
    readonly reason: string,
  ) {
    super(
      `The app is running, but its setup is not finished: the step "${step}" failed. ${reason}`,
    );
  }
}

/**
 * What a step said of itself when it printed something, or how it ended. What
 * the cluster answers repeats the whole command, with the secrets written into it.
 */
export function whyStepFailed(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const said = message
    .replace(/error executing command \[[\s\S]*\], /, '')
    .replace(/^exec failed: [^—]*— (?=\S)/, '')
    .trim();
  const silent = /^exec failed: .*exit code:? (\d+)$/.exec(said);
  return silent ? `It ended with code ${silent[1]} and said nothing.` : said;
}

/** Null for a failure that leaves nothing to go on from. */
export function stoppedBy(
  error: unknown,
): Pick<InstallResume, 'stoppedAt' | 'step' | 'reason'> | null {
  if (error instanceof DidNotStartError) return { stoppedAt: 'start' };
  return error instanceof LastStepFailedError
    ? { stoppedAt: 'step', step: error.step, reason: error.reason }
    : null;
}

/**
 * The first steps that need neither an address nor a sign-in. They run before
 * the application can be reached: an administrator created afterwards leaves
 * the setup page open to whoever arrives first.
 */
export function splitAtAddress(steps: CatalogPostInstallStep[]): {
  before: CatalogPostInstallStep[];
  after: CatalogPostInstallStep[];
} {
  const first = steps.findIndex((step) => {
    const needs = stepNeeds(step);
    return (
      needs.calls ||
      needs.signIn ||
      needs.ownAddress ||
      needs.addressesOf.length > 0
    );
  });
  const at = first === -1 ? steps.length : first;
  return { before: steps.slice(0, at), after: steps.slice(at) };
}

/** Sign-in and optional features are added to an application that works without them. */
export function mayBeMissing(step: CatalogPostInstallStep): boolean {
  return !!step.when?.option || stepNeeds(step).signIn;
}

export function withSteps(
  spec: CatalogSpec,
  postInstall: CatalogPostInstallStep[],
): CatalogSpec {
  return { ...spec, postInstall };
}
