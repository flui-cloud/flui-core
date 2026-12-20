import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';

export type ReadinessConditionId =
  | 'policy'
  | 'destination'
  | 'off-provider'
  | 'recipient'
  | 'fresh-backup'
  | 'decisions';

export interface ReadinessCondition {
  id: ReadinessConditionId;
  ok: boolean;
  says: string;
  /** The command that makes it true, when it is false. */
  fix?: string;
}

export interface PlatformReadinessInput {
  controlProvider: string | null;
  policy: {
    id: string;
    enabled: boolean;
    recipient: string | null;
    lastSuccessAt: Date | null;
  } | null;
  destinations: Array<{ name: string; provider: StorageBackendProvider }>;
  /** Newest application, backup policy or zone assignment created, if any. */
  lastAddedAt: Date | null;
  undecidedVolumes: number;
}

const STORAGE_OF_PROVIDER: Record<string, StorageBackendProvider> = {
  hetzner: StorageBackendProvider.HETZNER_OBJECT_STORAGE,
  scaleway: StorageBackendProvider.SCALEWAY_OBJECT_STORAGE,
  ovh: StorageBackendProvider.OVH_OBJECT_STORAGE,
};

/**
 * What must hold for this installation to be rebuilt after losing its control
 * cluster, as far as the installation itself can see. The key kept on the
 * workstation and its recovery copy are checked by the CLI.
 */
export function evaluatePlatformReadiness(
  input: PlatformReadinessInput,
): ReadinessCondition[] {
  const { policy, destinations } = input;
  const sameProvider = input.controlProvider
    ? STORAGE_OF_PROVIDER[input.controlProvider]
    : undefined;
  const outside = destinations.filter((d) => d.provider !== sameProvider);

  return [
    policy?.enabled
      ? { id: 'policy', ok: true, says: 'The platform backup is on' }
      : {
          id: 'policy',
          ok: false,
          says: policy
            ? 'The platform backup is paused'
            : 'There is no platform backup',
          fix: policy
            ? `flui backup policy resume ${policy.id}`
            : 'flui backup enable platform -D <destination>',
        },
    destinations.length > 0
      ? {
          id: 'destination',
          ok: true,
          says: `It writes to ${destinations.map((d) => d.name).join(', ')}`,
        }
      : {
          id: 'destination',
          ok: false,
          says: 'It has nowhere to write',
          fix: 'flui backup quick-setup',
        },
    offProvider(destinations.length, outside),
    policy?.recipient
      ? {
          id: 'recipient',
          ok: true,
          says: 'Backups are sealed to your platform key',
        }
      : {
          id: 'recipient',
          ok: false,
          says: 'No platform key is set, so the platform backup cannot run',
          fix: 'flui backup platform init',
        },
    freshness(input),
    input.undecidedVolumes === 0
      ? {
          id: 'decisions',
          ok: true,
          says: 'Every volume with data has a backup decision',
        }
      : {
          id: 'decisions',
          ok: false,
          says: `${input.undecidedVolumes} volume${input.undecidedVolumes === 1 ? '' : 's'} with data ${input.undecidedVolumes === 1 ? 'needs' : 'need'} a backup decision`,
          fix: 'flui backup status',
        },
  ];
}

/** Without these the platform backup cannot run at all. */
export const READINESS_BLOCKERS: readonly ReadinessConditionId[] = [
  'policy',
  'destination',
  'recipient',
];

/** Long enough for a daily schedule to pick up what was just added. */
export const ADDED_GRACE_MS = 26 * 60 * 60 * 1000;

/**
 * The failing conditions an alert should carry. Something added after the last
 * good backup is not news until the schedule had its chance to copy it.
 */
export function conditionsWorthAnAlert(
  input: PlatformReadinessInput,
  now: Date,
  graceMs: number = ADDED_GRACE_MS,
): ReadinessCondition[] {
  const waitingForSchedule =
    !!input.policy?.lastSuccessAt &&
    !!input.lastAddedAt &&
    now.getTime() - input.lastAddedAt.getTime() < graceMs;
  return evaluatePlatformReadiness(input).filter(
    (c) => !c.ok && !(c.id === 'fresh-backup' && waitingForSchedule),
  );
}

function offProvider(
  total: number,
  outside: Array<{ name: string }>,
): ReadinessCondition {
  if (outside.length > 0) {
    return {
      id: 'off-provider',
      ok: true,
      says: `${outside[0].name} is outside the provider of the control cluster`,
    };
  }
  return {
    id: 'off-provider',
    ok: false,
    says:
      total === 0
        ? 'No copy is kept outside the provider of the control cluster'
        : 'Every copy is at the provider of the control cluster, so losing that provider loses them too',
    fix: 'flui provider connect <provider>, then flui backup quick-setup',
  };
}

function freshness(input: PlatformReadinessInput): ReadinessCondition {
  const last = input.policy?.lastSuccessAt ?? null;
  const fix = input.policy
    ? `flui backup job run --policy ${input.policy.id}`
    : undefined;
  if (!last) {
    return {
      id: 'fresh-backup',
      ok: false,
      says: 'No platform backup has succeeded yet',
      fix,
    };
  }
  if (input.lastAddedAt && input.lastAddedAt > last) {
    return {
      id: 'fresh-backup',
      ok: false,
      says: `Something was added after the last good backup (${last.toISOString()}): it would be missing from a rebuild`,
      fix,
    };
  }
  return {
    id: 'fresh-backup',
    ok: true,
    says: `The last good backup (${last.toISOString()}) holds everything there is`,
  };
}
