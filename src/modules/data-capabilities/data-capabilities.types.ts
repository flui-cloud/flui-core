export const DATA_MODES = [
  'empty',
  'seeded',
  'definitions',
  'restore',
  'pitr',
  'live_clone',
  'volume_copy',
] as const;
export type DataMode = (typeof DATA_MODES)[number];

export const DATA_REACHES = ['same_cluster', 'other_cluster'] as const;
export type DataReach = (typeof DATA_REACHES)[number];

export const DATA_STATES = [
  'supported',
  'unverified',
  'partial',
  'unsupported',
] as const;
export type DataState = (typeof DATA_STATES)[number];

/** Whose limit it is: Flui's code, the installed version or image, or the engine itself. */
export const DATA_LIMITS = ['flui', 'version', 'engine'] as const;
export type DataLimit = (typeof DATA_LIMITS)[number];

/** What Flui's code does today, before anyone asks whether it was proven. */
export type Implementation = 'complete' | 'partial' | 'none';

export interface ModeSpec {
  implementation: Implementation;
  /** Null only when the implementation is complete. */
  limit: DataLimit | null;
  method: string | null;
  /** Why it is partial or missing. */
  reason: string | null;
  /** What the source notices while it runs. */
  sourceImpact: string | null;
  requirements: string[];
}

export interface DataStoreDescriptor {
  key: string;
  label: string;
  /** The versions the answers are about, by prefix: `17` covers `17.2`. Empty when they hold for any. */
  versions: string[];
  /** Its data is loaded into a version Flui picks, so an unknown one may not fit. */
  movesToFluiVersion?: true;
  holdsData: boolean;
  modes: Record<DataMode, Record<DataReach, ModeSpec>>;
}

/** One mode tried on a real cluster. */
export interface LiveProof {
  descriptor: string;
  version: string;
  mode: DataMode;
  reach: DataReach;
  testedAt: string;
  release: string;
  note: string;
}
