import { STORAGE_OF_PROVIDER } from '../../../src/modules/backups/utils/platform-readiness.util';

export interface SetupState {
  vaultRecipient: string | null;
  recoveryRecipient: string | null;
  controlProvider: string | null;
  policy: {
    id: string;
    enabled: boolean;
    recipient: string | null;
    destinationCount: number;
  } | null;
  destinations: Array<{ id: string; name: string; provider: string }>;
  /** False when there is no good backup, or something was added after it. */
  backupFresh: boolean;
  chosenDestination?: string;
}

export type SetupStep =
  | { kind: 'init'; says: string }
  | { kind: 'recovery-copy'; says: string }
  | { kind: 'create'; destinationId: string; says: string }
  | { kind: 'resume'; policyId: string; says: string }
  | { kind: 'recipient'; policyId: string; says: string }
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
  return { steps };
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
    return {
      steps: [
        {
          kind: 'create',
          destinationId: destination.id,
          says: `Turn the platform backup on, writing to ${destination.name}`,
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
  return {
    blocked: {
      says: `No backup destination is outside ${state.controlProvider ?? 'the provider of the control cluster'}`,
      fix: 'flui provider connect <provider>, then flui backup quick-setup',
    },
  };
}

function pickDestination(
  state: SetupState,
): { id: string; name: string } | undefined {
  if (state.chosenDestination) {
    return state.destinations.find(
      (d) =>
        d.id === state.chosenDestination || d.name === state.chosenDestination,
    );
  }
  const own = state.controlProvider
    ? STORAGE_OF_PROVIDER[state.controlProvider]
    : undefined;
  const known = new Set<string>(Object.values(STORAGE_OF_PROVIDER));
  const outside = state.destinations.filter((d) => d.provider !== own);
  return outside.find((d) => known.has(d.provider)) ?? outside[0] ?? undefined;
}
