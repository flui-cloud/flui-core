import { ApiClient, ApiError } from './api-client';
import { plural } from './installation-release-render';
import { describeError } from 'src/modules/shared/utils/error.util';
import type {
  InstallationReleasePlan,
  InstallationReleaseResult,
} from '../../../src/modules/installation-release/installation-release.types';
import type { DestinationReleasePlan } from '../../../src/modules/backups/utils/destination-release.util';

export type {
  InstallationReleasePlan,
  InstallationReleaseResult,
} from '../../../src/modules/installation-release/installation-release.types';
export type {
  DestinationReleasePlan,
  DestinationReleaseResult,
} from '../../../src/modules/backups/utils/destination-release.util';

const PLAN_TIMEOUT_MS = 5 * 60_000;
const RELEASE_TIMEOUT_MS = 30 * 60_000;

export class InstallationReleaseClient {
  constructor(private readonly api: ApiClient) {}

  get apiUrl(): string {
    return this.api.getBaseUrl();
  }

  plan(): Promise<InstallationReleasePlan> {
    return this.api.get('/infrastructure/installation/release/plan', {
      timeoutMs: PLAN_TIMEOUT_MS,
    });
  }

  release(deleteBackups: boolean): Promise<InstallationReleaseResult> {
    return this.api.post(
      '/infrastructure/installation/release',
      { deleteBackups },
      { timeoutMs: RELEASE_TIMEOUT_MS },
    );
  }
}

export type ReleaseAccess =
  | { kind: 'ready'; apiUrl: string; apiKey: string }
  | { kind: 'unavailable'; warning: string };

const LEFT_BEHIND =
  'the DNS records and backups this installation published are left as they are';

export function releaseAccess(config: {
  getApiUrl(): string | null;
  getApiKey(): string | null;
}): ReleaseAccess {
  const apiUrl = config.getApiUrl();
  if (!apiUrl) {
    return {
      kind: 'unavailable',
      warning: `No Flui API is configured for this context, so ${LEFT_BEHIND}.`,
    };
  }
  const apiKey = config.getApiKey();
  if (!apiKey) {
    return {
      kind: 'unavailable',
      warning:
        `You are not signed in to the Flui API, so ${LEFT_BEHIND}. ` +
        'Sign in with `flui auth login` and run destroy again to release them first.',
    };
  }
  return { kind: 'ready', apiUrl, apiKey };
}

export type PlanFailure =
  | { kind: 'continue'; warning: string }
  | { kind: 'stop'; message: string };

const SKIP_HINT = 'pass --skip-release to delete the servers without it';

/** An API that cannot answer is warned about; one that answers no is not overridden. */
export function classifyPlanFailure(err: unknown, apiUrl: string): PlanFailure {
  const status = err instanceof ApiError ? err.statusCode : undefined;
  const reason = describeError(err);
  if (status === undefined) {
    return {
      kind: 'continue',
      warning: `The Flui API at ${apiUrl} did not answer, so ${LEFT_BEHIND}. (${reason})`,
    };
  }
  if (status === 404) {
    return {
      kind: 'continue',
      warning: `This installation's API predates releasing what it published, so ${LEFT_BEHIND}.`,
    };
  }
  if (status === 401) {
    return {
      kind: 'stop',
      message: `The Flui API at ${apiUrl} did not accept your sign-in. Sign in again with \`flui auth login\`, or ${SKIP_HINT}.`,
    };
  }
  if (status === 403) {
    return {
      kind: 'stop',
      message: `Releasing what this installation published needs the Owner role, and your account does not have it. Sign in as an owner, or ${SKIP_HINT}.`,
    };
  }
  return {
    kind: 'stop',
    message: `The Flui API could not say what this installation published: ${reason}. Try again, or ${SKIP_HINT}.`,
  };
}

export function controlClusterMismatch(
  plan: Pick<InstallationReleasePlan, 'controlCluster'>,
  local: { id: string; name: string },
  apiUrl: string,
): string | null {
  if (plan.controlCluster?.id === local.id) return null;
  const answered = plan.controlCluster
    ? `belongs to the installation on ${plan.controlCluster.name}`
    : 'does not name the control cluster it runs on';
  return (
    `The Flui API at ${apiUrl} ${answered}, not to ${local.name}. ` +
    `Point this context at the right API with \`flui config set api-url <url>\`, or ${SKIP_HINT}.`
  );
}

export function releasableDestinations(
  plan: Pick<InstallationReleasePlan, 'destinations'>,
): DestinationReleasePlan[] {
  return plan.destinations.filter((d) => !d.refusal);
}

export type BackupChoice =
  | { kind: 'delete' }
  | { kind: 'keep' }
  | { kind: 'ask' }
  | { kind: 'refuse'; message: string };

export function resolveBackupChoice(input: {
  deleteFlag: boolean;
  keepFlag: boolean;
  interactive: boolean;
  releasable: number;
}): BackupChoice {
  if (input.deleteFlag && input.keepFlag) {
    return {
      kind: 'refuse',
      message: 'Pass either --delete-backups or --keep-backups, not both.',
    };
  }
  if (input.deleteFlag) return { kind: 'delete' };
  if (input.keepFlag || input.releasable === 0) return { kind: 'keep' };
  if (input.interactive) return { kind: 'ask' };
  return {
    kind: 'refuse',
    message:
      `This installation keeps backups in ${plural(input.releasable, 'destination')} Flui provisioned, ` +
      'and nothing can ask what should happen to them. ' +
      'Pass --delete-backups to delete them with the buckets Flui created, or --keep-backups to leave them in place.',
  };
}

export function releaseFailures(result: InstallationReleaseResult): number {
  return (
    result.dns.failed.length +
    result.backups.destinations.filter((d) => d.error).length
  );
}
