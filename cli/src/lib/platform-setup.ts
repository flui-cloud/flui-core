import { STORAGE_OF_PROVIDER } from '../../../src/modules/backups/utils/platform-readiness.util';
import {
  placementOf,
  placedByStorageType,
} from '../../../src/modules/backups/utils/destination-placement.util';
import type { StorageBackendProvider } from '../../../src/modules/storage/enums/storage-backend-provider.enum';

export interface SetupState {
  vaultRecipient: string | null;
  recoveryRecipient: string | null;
  controlProvider: string | null;
  policy: {
    id: string;
    enabled: boolean;
    recipient: string | null;
    destinationCount: number;
    /** Ids of the destinations it writes to. */
    destinationIds?: string[];
    sameProviderAccepted?: boolean;
  } | null;
  destinations: Array<{
    id: string;
    name: string;
    provider: string;
    endpoint?: string;
  }>;
  /** False when there is no good backup, or something was added after it. */
  backupFresh: boolean;
  chosenDestination?: string;
  /** Fingerprints of what opens the storage of the backup. */
  storage?: {
    /** Null when Flui does not say: older, or no backup set up yet. */
    now: string | null;
    kept: string | null;
    inRecovery: string | null;
  };
  /** The person passed --same-provider. */
  acceptSameProvider?: boolean;
}

export type SetupStep =
  | { kind: 'init'; says: string }
  | { kind: 'recovery-copy'; says: string }
  | {
      kind: 'create';
      destinationId: string;
      says: string;
      sameProvider: boolean;
    }
  | { kind: 'accept-same-provider'; policyId: string; says: string }
  | { kind: 'resume'; policyId: string; says: string }
  | { kind: 'recipient'; policyId: string; says: string }
  | { kind: 'storage-access'; says: string }
  | { kind: 'run'; says: string };

export interface SetupPlan {
  steps: SetupStep[];
  /** Set when a person has to act before the plan can finish. */
  blocked?: { says: string; fix: string };
}

/**
 * The steps that bring the platform part of a rebuild to the state
 * `flui backup platform status` checks, skipping every one already true.
 */
export function planPlatformSetup(state: SetupState): SetupPlan {
  const steps = keySteps(state);
  const policy = policySteps(state);
  if ('blocked' in policy) return { steps, blocked: policy.blocked };
  steps.push(...policy.steps);

  const changesWhatIsSealed = steps.some(
    (s) => s.kind === 'create' || s.kind === 'recipient' || s.kind === 'init',
  );
  if (!state.backupFresh || changesWhatIsSealed) {
    steps.push({ kind: 'run', says: 'Take a platform backup now' });
  }
  if (state.storage && (changesWhatIsSealed || storageIsStale(state.storage))) {
    return {
      steps: [
        // The last step writes the recovery copy again, with everything in it.
        ...steps.filter((s) => s.kind !== 'recovery-copy'),
        {
          kind: 'storage-access',
          says: 'Keep what opens the storage of the backup in your vault and its recovery copy',
        },
      ],
    };
  }
  return { steps };
}

function storageIsStale({
  now,
  kept,
  inRecovery,
}: NonNullable<SetupState['storage']>): boolean {
  return !!now && (kept !== now || inRecovery !== now);
}

function keySteps(state: SetupState): SetupStep[] {
  if (!state.vaultRecipient) {
    return [
      {
        kind: 'init',
        says: 'Create the platform key in your vault and write its recovery copy',
      },
    ];
  }
  if (state.recoveryRecipient !== state.vaultRecipient) {
    return [
      {
        kind: 'recovery-copy',
        says: 'Write a recovery copy of the platform key',
      },
    ];
  }
  return [];
}

function policySteps(
  state: SetupState,
): { steps: SetupStep[] } | { blocked: NonNullable<SetupPlan['blocked']> } {
  const { policy } = state;
  if (!policy || policy.destinationCount === 0) return creationStep(state);
  const steps: SetupStep[] = [];
  if (writesOnlyAtOwnProvider(state) && !policy.sameProviderAccepted) {
    if (!state.acceptSameProvider) {
      return {
        blocked: {
          says: `The platform backup writes only to ${state.controlProvider}, the provider of the control cluster, ${
            refusedToRun(state)
              ? 'so it refuses to run until you choose'
              : 'so losing that provider loses every copy: choose where it should be'
          }`,
          fix: `flui provider connect <provider>, then flui backup quick-setup; or keep it there: flui backup platform setup --same-provider`,
        },
      };
    }
    steps.push({
      kind: 'accept-same-provider',
      policyId: policy.id,
      says: `Keep the platform backup at ${state.controlProvider}, the provider of the control cluster`,
    });
  }
  if (!policy.enabled) {
    steps.push({
      kind: 'resume',
      policyId: policy.id,
      says: 'Resume the paused platform backup',
    });
  }
  const key = state.vaultRecipient;
  if (!policy.recipient) {
    steps.push({
      kind: 'recipient',
      policyId: policy.id,
      says: 'Seal the platform backups to the key in your vault',
    });
  } else if (key && policy.recipient !== key) {
    steps.push({
      kind: 'recipient',
      policyId: policy.id,
      says: 'Seal the next platform backups to the key in your vault (the key they are sealed to now is not in it)',
    });
  }
  return { steps };
}

function creationStep(
  state: SetupState,
): { steps: SetupStep[] } | { blocked: NonNullable<SetupPlan['blocked']> } {
  const destination = pickDestination(state);
  if (destination) {
    const sameProvider = isOwnProvider(state, destination);
    if (sameProvider && !state.acceptSameProvider) {
      return { blocked: ownProviderBlock(state, destination.name) };
    }
    return {
      steps: [
        {
          kind: 'create',
          destinationId: destination.id,
          says: sameProvider
            ? `Turn the platform backup on, writing to ${destination.name} at ${state.controlProvider}, the provider of the control cluster`
            : `Turn the platform backup on, writing to ${destination.name}`,
          sameProvider,
        },
      ],
    };
  }
  if (state.chosenDestination) {
    return {
      blocked: {
        says: `No backup destination is called ${state.chosenDestination}`,
        fix: 'flui backup destination list',
      },
    };
  }
  const own = state.destinations[0];
  if (own) return { blocked: ownProviderBlock(state, own.name) };
  return {
    blocked: {
      says: 'There is no backup destination',
      fix: 'flui provider connect <provider>, then flui backup quick-setup',
    },
  };
}

function ownProviderBlock(
  state: SetupState,
  name: string,
): NonNullable<SetupPlan['blocked']> {
  return {
    says: `${name} is at ${state.controlProvider}, the provider of the control cluster: an outage there would take Flui and the copy it is rebuilt from together`,
    fix: 'flui provider connect <provider>, then flui backup quick-setup; or keep it there: flui backup platform setup --same-provider',
  };
}

function isOwnProvider(
  state: SetupState,
  destination: SetupState['destinations'][number],
): boolean {
  return (
    placementOf(
      state.controlProvider,
      destination.provider as StorageBackendProvider,
      destination.endpoint,
    ) === 'same-provider'
  );
}

function writesOnlyAtOwnProvider(state: SetupState): boolean {
  const ids = state.policy?.destinationIds ?? [];
  const used = state.destinations.filter((d) => ids.includes(d.id));
  return used.length > 0 && used.every((d) => isOwnProvider(state, d));
}

function refusedToRun(state: SetupState): boolean {
  const ids = state.policy?.destinationIds ?? [];
  return state.destinations.some(
    (d) =>
      ids.includes(d.id) &&
      placedByStorageType(
        state.controlProvider,
        d.provider as StorageBackendProvider,
      ),
  );
}

function pickDestination(
  state: SetupState,
): { id: string; name: string; provider: string } | undefined {
  if (state.chosenDestination) {
    return state.destinations.find(
      (d) =>
        d.id === state.chosenDestination || d.name === state.chosenDestination,
    );
  }
  const known = new Set<string>(Object.values(STORAGE_OF_PROVIDER));
  const outside = state.destinations.filter((d) => !isOwnProvider(state, d));
  const offsite =
    outside.find((d) => known.has(d.provider)) ?? outside[0] ?? undefined;
  if (offsite) return offsite;
  return state.acceptSameProvider ? state.destinations[0] : undefined;
}
