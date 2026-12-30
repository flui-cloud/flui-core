import type {
  DataRun,
  DataWanted,
  InstanceData,
} from '../data/instance-data.core';
import type { RealDataRequest } from '../data/real/real-data.core';
import type {
  StackInstanceDependencyChoice,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import type { CarriedKey } from './copy-keys.core';
import { holdsPeople, isInside } from './real-data-held.core';

/**
 * Stopped in `failed` and `needs_check` until somebody tries again or gives it
 * up; in `leaving` what was made for it is being removed.
 */
export const CLONING_STATES = [
  'making',
  'failed',
  'needs_check',
  'leaving',
] as const;
export type CloningState = (typeof CLONING_STATES)[number];

/**
 * What a permanent copy is being made from and how far it is. It stays on the
 * new stack until the copy runs, and does not need the original.
 */
export interface StackCloning {
  /** The sealed snapshot of the original. */
  snapshot: string;
  versions: StackInstanceVersion[];
  from: { stackId: string; name: string; clusterId?: string };
  requestedBy: string | null;
  state: CloningState;
  /** Goes up each time something else is wanted: older work no longer counts. */
  attempt: number;
  operationId: string;
  /** All it has made, which is all that giving it up may remove. */
  applicationIds: string[];
  installIds: string[];
  dataCheckedAt?: string | null;
  error?: string | null;
  /** Who asked for the data of the original, when somebody did. Without it, the copy starts empty. */
  realData?: RealDataRequest;
  dataWanted?: DataWanted;
  /** Where its applications run, and what their names end with. Recorded with `realData`. */
  namespace?: string;
  code?: string;
  dependencyChoices?: StackInstanceDependencyChoice[];
  /** What was done to its data so far. Only whoever holds it writes it. */
  data?: InstanceData;
  /** The keys of the original it was given, for as long as it exists. */
  keysTaken?: CarriedKey[];
  lock?: { token: string; until: string } | null;
}

/** What a finished copy says of the data it was made with. Nobody follows what becomes of it later. */
export interface CopiedData {
  /** The stack it comes from, by the name it had then. */
  from: string;
  at: string;
  /** Some of it was copied as it is in the original, as far as Flui knows. */
  notAnonymized: boolean;
  /** Both were on one cluster, where nothing separates their networks. */
  reachesOriginal?: boolean;
  /** How its brokers were set up, what came along and what stayed behind: a person has to finish it. */
  setUp?: DataRun[];
}

/** Where the original was is not known of some: said as if it were beside. */
export const reachesOriginal = (
  { from }: Pick<StackCloning, 'from'>,
  clusterId: string,
): boolean => !from.clusterId || from.clusterId === clusterId;

export const copiedDataOf = (
  cloning: StackCloning,
  clusterId: string,
): CopiedData | null => {
  const { from, data } = cloning;
  if (!isInside(data)) return null;
  // What filled a database is closed once it is there, so the last one counts.
  const filled = new Map(
    data.runs
      .filter((r) => r.kind === 'copy' && r.state === 'done')
      .map((r) => [r.component, r.id]),
  );
  const setUp = data.runs.filter((r) =>
    r.kind === 'definitions'
      ? !r.closed
      : !!r.log && filled.get(r.component) === r.id,
  );
  return {
    from: from.name,
    at: data.real.at,
    notAnonymized: holdsPeople(data),
    reachesOriginal: reachesOriginal(cloning, clusterId),
    ...(setUp.length ? { setUp } : {}),
  };
};

/** A worker is on it, or should be. */
export const isWorkedOn = ({ state }: Pick<StackCloning, 'state'>): boolean =>
  state === 'making' || state === 'leaving';

export const isLocked = (
  { lock }: Pick<StackCloning, 'lock'>,
  now = Date.now(),
): boolean => !!lock && Date.parse(lock.until) > now;

/** The data of the original was asked for and is not there, whole and checked: going on means copying it again. */
export const awaitsRealData = ({
  realData,
  data,
}: Pick<StackCloning, 'realData' | 'data'>): boolean =>
  !!realData && data?.real?.state !== 'ready';
