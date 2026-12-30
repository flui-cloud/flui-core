/** How many temporary instances there may be, and how much one may use. */
export interface InstanceLimits {
  perStack: number;
  perProject: number;
  perInstallation: number;
  /** The ceiling of all the containers of one instance together. */
  cpuMillicores: number;
  memoryMi: number;
  /** The sizes its volumes declare, together. */
  storageMi: number;
  /** From its creation, extensions included. */
  maxHours: number;
  /**
   * The size of a volume is a request, not a ceiling. With this an instance is
   * only made where Flui can stop its volumes at `storageMi`; without it that
   * number only counts what is declared.
   */
  diskMustHold: boolean;
  /** Hours without a visit before one falls asleep by itself. Null: never. */
  sleepAfterHours: number | null;
  /** Whether one may be asked for with addresses anybody can open, without a sign-in. */
  openAddresses: boolean;
}

/** The longest one that runs code of another repository lives, extensions included. */
export const FORK_HOURS = 24;

/** How many of the instances of a stack may be of forks: never all of them, unless it may only have one. */
export const forkShare = ({ perStack }: InstanceLimits): number =>
  perStack && Math.max(1, Math.floor(perStack / 2));

/**
 * Half the memory and storage: whoever wrote that code is nobody of this
 * installation. Not the CPU: half of the default is less than the PostgreSQL of
 * the catalog may use by itself, so no instance with a database would be made.
 */
export function forkLimits(limits: InstanceLimits): InstanceLimits {
  const half = (value: number) => Math.floor(value / 2);
  return {
    ...limits,
    memoryMi: half(limits.memoryMi),
    storageMi: half(limits.storageMi),
    maxHours: Math.min(FORK_HOURS, limits.maxHours),
    openAddresses: false,
  };
}

export type InstanceCeiling = Pick<
  InstanceLimits,
  'cpuMillicores' | 'memoryMi' | 'storageMi' | 'diskMustHold'
>;

export const DEFAULT_INSTANCE_LIMITS: InstanceLimits = {
  perStack: 3,
  perProject: 5,
  perInstallation: 10,
  cpuMillicores: 4000,
  memoryMi: 8192,
  storageMi: 20480,
  maxHours: 14 * 24,
  diskMustHold: false,
  sleepAfterHours: null,
  openAddresses: false,
};

export const DEFAULT_INSTANCE_HOURS = 3 * 24;

type NumericLimit = Exclude<
  keyof InstanceLimits,
  'diskMustHold' | 'openAddresses'
>;

/** The lowest and highest value each can be set to. */
export const LIMIT_RANGE: Record<NumericLimit, [number, number]> = {
  perStack: [0, 100],
  perProject: [0, 200],
  perInstallation: [0, 500],
  cpuMillicores: [100, 256_000],
  memoryMi: [128, 1_048_576],
  storageMi: [0, 10_485_760],
  maxHours: [1, 90 * 24],
  sleepAfterHours: [1, 14 * 24],
};
export const NUMERIC_LIMITS = Object.keys(LIMIT_RANGE) as NumericLimit[];

const PROJECT_LIMITS = [
  ...NUMERIC_LIMITS.filter((key) => key !== 'perInstallation'),
  'diskMustHold',
  'openAddresses',
] as (keyof InstanceLimits)[];

/** The limits that were given, and nothing else that came with them. */
export function givenLimits(
  asked: Partial<InstanceLimits>,
  of: 'installation' | 'project',
): Partial<InstanceLimits> {
  const keys: (keyof InstanceLimits)[] =
    of === 'project'
      ? PROJECT_LIMITS
      : [...NUMERIC_LIMITS, 'diskMustHold', 'openAddresses'];
  return Object.fromEntries(
    keys.map((key) => [key, asked[key]]).filter(([, value]) => value != null),
  );
}

export function installationLimits(
  stored: Partial<InstanceLimits> | null | undefined,
): InstanceLimits {
  return { ...DEFAULT_INSTANCE_LIMITS, ...definedOf(stored) };
}

/** A project can only ask for less: lowering the installation's limit lowers every project's. */
export function limitsFor(
  installation: InstanceLimits,
  project: Partial<InstanceLimits> | null | undefined,
): InstanceLimits {
  const own = definedOf(project);
  const limits = { ...installation };
  for (const key of NUMERIC_LIMITS) {
    if (own[key] == null) continue;
    limits[key] = Math.min(installation[key] ?? Infinity, own[key]);
  }
  limits.diskMustHold = installation.diskMustHold || own.diskMustHold === true;
  limits.openAddresses =
    installation.openAddresses && own.openAddresses !== false;
  return limits;
}

/** Whose limit it is, to say where it can be changed. */
export const setBy = (
  key: NumericLimit | 'openAddresses',
  installation: InstanceLimits,
  project: Partial<InstanceLimits> | null | undefined,
): 'this project' | 'this installation' => {
  const own = project?.[key];
  const narrower =
    typeof own === 'boolean'
      ? !own && installation.openAddresses
      : own != null && own < ((installation[key] as number) ?? Infinity);
  return narrower ? 'this project' : 'this installation';
};

/**
 * The first limit a project sets above what the installation allows. One that
 * is no more than what it had is not: it was set before the installation
 * lowered its own, and has no effect above it.
 */
export function aboveInstallation(
  installation: InstanceLimits,
  project: Partial<InstanceLimits>,
  before?: Partial<InstanceLimits> | null,
): NumericLimit | null {
  return (
    NUMERIC_LIMITS.find(
      (key) =>
        (project[key] ?? 0) >
        Math.max(installation[key] ?? Infinity, before?.[key] ?? 0),
    ) ?? null
  );
}

function definedOf(
  limits: Partial<InstanceLimits> | null | undefined,
): Partial<InstanceLimits> {
  return Object.fromEntries(
    Object.entries(limits ?? {}).filter(([, value]) => value != null),
  );
}
