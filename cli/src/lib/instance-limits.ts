import chalk from 'chalk';
import { formatBytes } from './format-bytes';
import type {
  InstanceLimitsInput,
  InstanceSettings,
  ProjectLimits,
} from './stack-copy-client';
import { hoursOf } from './stack-copy-input';
import { cores } from './stack-copy-view';

type Numeric = Exclude<keyof InstanceSettings['ranges'], never>;
export type LimitKey = Numeric | 'diskMustHold' | 'openAddresses';

const count: (n: number) => string = String;
const mib = (n: number) => formatBytes(n * 1024 * 1024);
const life = (h: number) => (h % 24 === 0 ? `${h / 24}d` : `${h}h`);

function whole(text: string, option: string): number {
  if (/^\d+$/.test(text)) return Number(text);
  throw new Error(`${option} takes a whole number (got "${text}")`);
}
function millicores(text: string, option: string): number {
  if (/^\d+m$/.test(text)) return Number(text.slice(0, -1));
  if (/^\d+(\.\d{1,3})?$/.test(text)) return Math.round(Number(text) * 1000);
  throw new Error(`${option} takes CPUs: 4, 0.5 or 500m (got "${text}")`);
}
function mebibytes(text: string, option: string): number {
  const [, size, unit] = /^(\d+)(Mi|Gi)B?$/.exec(text) ?? [];
  if (!size) {
    throw new Error(`${option} takes a size: 512MiB, 8GiB (got "${text}")`);
  }
  return Number(size) * (unit === 'Gi' ? 1024 : 1);
}

/** The flag of each limit, how it is read and how it is said. */
export const LIMITS: Array<{
  key: LimitKey;
  flag: string;
  what: string;
  read: (text: string, option: string) => number;
  say: (value: number) => string;
}> = [
  {
    key: 'perStack',
    flag: 'per-stack',
    what: 'Instances of one stack',
    read: whole,
    say: count,
  },
  {
    key: 'perProject',
    flag: 'per-project',
    what: 'Instances of one project',
    read: whole,
    say: count,
  },
  {
    key: 'perInstallation',
    flag: 'per-installation',
    what: 'Instances in this installation',
    read: whole,
    say: count,
  },
  {
    key: 'cpuMillicores',
    flag: 'cpu',
    what: 'CPU of one instance',
    read: millicores,
    say: cores,
  },
  {
    key: 'memoryMi',
    flag: 'memory',
    what: 'Memory of one instance',
    read: mebibytes,
    say: mib,
  },
  {
    key: 'storageMi',
    flag: 'storage',
    what: 'Storage of one instance',
    read: mebibytes,
    say: mib,
  },
  {
    key: 'maxHours',
    flag: 'max-life',
    what: 'Longest life, extensions included',
    read: hoursOf,
    say: life,
  },
  {
    key: 'sleepAfterHours',
    flag: 'sleep-after',
    what: 'Falls asleep without visits after',
    read: hoursOf,
    say: life,
  },
];
/** An installation older than one of them does not say its range. */
const knownTo = ({ ranges }: Pick<InstanceSettings, 'ranges'>) =>
  LIMITS.filter(({ key }) => ranges[key as Numeric]);
const orNever = (value: number | null, say: (value: number) => string) =>
  value == null ? 'never' : say(value);
const DISK = 'disk-must-hold';
const OPEN = 'open-addresses';
const SWITCHES: Record<string, 'diskMustHold' | 'openAddresses'> = {
  [DISK]: 'diskMustHold',
  [OPEN]: 'openAddresses',
};

export type LimitFlags = Record<string, unknown>;

/** The limits the flags change. A number out of the range is refused here, in the units it was given in. */
export function askedLimits(
  flags: LimitFlags,
  { ranges }: Pick<InstanceSettings, 'ranges'>,
): InstanceLimitsInput {
  const asked: InstanceLimitsInput = {};
  for (const { key, flag, read, say } of LIMITS) {
    const text = flags[flag] as string | undefined;
    if (text === undefined) continue;
    const value = read(text, `--${flag}`);
    if (!ranges[key as Numeric]) {
      throw new Error(
        `This version of Flui has no --${flag}. Update it to use it.`,
      );
    }
    const { min, max } = ranges[key as Numeric];
    if (value < min || value > max) {
      throw new Error(`--${flag} goes from ${say(min)} to ${say(max)}.`);
    }
    asked[key as Numeric] = value;
  }
  for (const [flag, key] of Object.entries(SWITCHES)) {
    if (flags[flag] !== undefined) asked[key] = flags[flag] as boolean;
  }
  return asked;
}

export function resetKeys(flags: string[] = []): LimitKey[] {
  return flags.map(
    (flag) => SWITCHES[flag] ?? LIMITS.find((l) => l.flag === flag).key,
  );
}

/**
 * Every write replaces them all, so what was set before is sent again. One at
 * its default is left out: it goes on following it.
 */
export function nextLimits(
  now: Partial<InstanceLimitsInput>,
  asked: InstanceLimitsInput,
  reset: LimitKey[],
  defaults: Partial<InstanceLimitsInput> = {},
): InstanceLimitsInput {
  const merged = { ...now, ...asked };
  const keys: LimitKey[] = [
    ...LIMITS.map((l) => l.key),
    ...Object.values(SWITCHES),
  ];
  return Object.fromEntries(
    keys
      .filter((key) => !reset.includes(key))
      .map((key) => [key, merged[key]] as const)
      .filter(([key, value]) => value != null && value !== defaults[key]),
  );
}

const onOff = (value: boolean | undefined) => (value ? 'yes' : 'no');
const row = (cells: string[]) =>
  `   ${cells[0].padEnd(36)} ${cells[1].padEnd(12)} ${cells[2].padEnd(12)} ${cells[3] ?? ''}`.trimEnd();

export function installationLimitLines(s: InstanceSettings): string[] {
  return [
    chalk.dim(row(['LIMIT', 'NOW', 'DEFAULT', 'CAN BE'])),
    ...knownTo(s).map(({ key, what, say }) => {
      const { min, max } = s.ranges[key as Numeric];
      return row([
        what,
        orNever(s[key as Numeric], say),
        orNever(s.defaults[key as Numeric], say),
        `${say(min)} to ${say(max)}`,
      ]);
    }),
    row([
      'Only where storage can be held',
      onOff(s.diskMustHold),
      onOff(s.defaults.diskMustHold),
      'yes or no',
    ]),
    ...(s.openAddresses === undefined
      ? []
      : [
          row([
            'May be open without a sign-in',
            onOff(s.openAddresses),
            onOff(s.defaults.openAddresses),
            'yes or no',
          ]),
        ]),
    '',
    `   An instance lasts ${life(s.defaultHours)} when nobody says how long.`,
  ];
}

function opennessOf(
  own: ProjectLimits | null,
  installation: InstanceSettings,
): string {
  if (own?.openAddresses == null) return 'follows';
  return own.openAddresses && !installation.openAddresses
    ? 'no effect'
    : onOff(own.openAddresses);
}

export function projectLimitLines(
  own: ProjectLimits | null,
  installation: InstanceSettings,
): string[] {
  return [
    chalk.dim(row(['LIMIT', 'PROJECT', 'INSTALLATION'])),
    ...knownTo(installation)
      .filter((l) => l.key !== 'perInstallation')
      .map(({ key, what, say }) => {
        const set = own?.[key as keyof ProjectLimits] as number | undefined;
        return row([
          what,
          set == null ? 'follows' : say(set),
          orNever(installation[key as Numeric], say),
        ]);
      }),
    row([
      'Only where storage can be held',
      own?.diskMustHold == null ? 'follows' : onOff(own.diskMustHold),
      onOff(installation.diskMustHold),
    ]),
    ...(installation.openAddresses === undefined
      ? []
      : [
          row([
            'May be open without a sign-in',
            opennessOf(own, installation),
            onOff(installation.openAddresses),
          ]),
        ]),
    '',
    '   The lower of the two counts.',
  ];
}
