import * as fs from 'node:fs';
import { Args, Flags } from '@oclif/core';
import type { CopyAnswer, CopyVersion } from './stack-copy-client';
import { givenValues } from './stack-import';

const KINDS: Record<string, CopyVersion['from']> = {
  branch: 'branch',
  commit: 'commit',
  pr: 'pull_request',
  tag: 'tag',
  image: 'artifact',
};

export const COMPONENT_HELP =
  'Version of one component, as name=kind:value. The kinds: api=branch:feature/checkout, api=commit:4f1c2e9, api=pr:42, api=tag:v1.4.0, api=image:sha256:… Only versions already built can be used. A component left out runs what the stack runs now';

export const instanceArg = Args.string({
  description: 'The code of the instance, its key, its name or its id',
  required: true,
});

export const outputFlag = Flags.string({
  char: 'o',
  description: 'Output format. json asks nothing and prints only the answer',
  options: ['table', 'json'],
  default: 'table',
});

export const noWaitFlag = Flags.boolean({
  description: 'Return as soon as it is asked, without following it',
  default: false,
});

export const yesFlag = Flags.boolean({
  char: 'y',
  description: 'Do not ask for confirmation',
  default: false,
});

export const dataCheckedFlag = Flags.boolean({
  default: false,
  description:
    'You looked at its data after a release that may have left it half changed, and it is good. Flui cannot check it for you',
});

/** What can be said of any copy of a stack, temporary or permanent. */
export const copyFlags = {
  component: Flags.string({ multiple: true, description: COMPONENT_HELP }),
  shared: Flags.string({
    multiple: true,
    description:
      'What the copy uses for a shared dependency the stack asks about, as name=application. For another project: name=project/application',
  }),
  'shared-address': Flags.string({
    multiple: true,
    description:
      'The same with something outside this installation, as name=host or name=URL. Never with a password in it',
  }),
  values: Flags.string({
    description:
      'File with values for the variables of the copy: a YAML map by component, then by variable. Do not keep it in the repository',
  }),
  'value-from-env': Flags.string({
    multiple: true,
    description:
      'Take the value of a variable from the environment of this command, as component.VARIABLE=NAME. The value itself never goes on the command line',
  }),
  'same-as-original': Flags.string({
    multiple: true,
    description:
      'The copy may use the same address outside the stack as the original, as component.VARIABLE',
  }),
  'leave-empty': Flags.string({
    multiple: true,
    description: 'The copy goes without this one, as component.VARIABLE',
  }),
  cluster: Flags.string({
    description:
      'Cluster the copy runs on, by name or id (default: the one of the stack)',
  }),
};

export interface CopyFlags {
  component?: string[];
  values?: string;
  'value-from-env'?: string[];
  'same-as-original'?: string[];
  'leave-empty'?: string[];
}

export function versionOf(flag: string): CopyVersion {
  const [, component, kind, ref] =
    /^([^=]+)=([a-z]+):(.+)$/.exec(flag.trim()) ?? [];
  const from = KINDS[kind];
  if (!from) {
    throw new Error(
      `--component takes a name, a kind and a value: --component api=branch:feature/checkout. The kinds are ${Object.keys(KINDS).join(', ')} (got "${flag}")`,
    );
  }
  return {
    component,
    from,
    ref: from === 'pull_request' ? ref.replace(/^#/, '') : ref,
  };
}

export function placeOf(flag: string, option: string): [string, string] {
  const dot = flag.indexOf('.');
  if (dot < 1 || dot === flag.length - 1) {
    throw new Error(
      `${option} takes a component and a variable: ${option} api.PARTNER_URL (got "${flag}")`,
    );
  }
  return [flag.slice(0, dot), flag.slice(dot + 1)];
}

/** The answers the flags give. A value is never repeated in an error. */
export function answersOf(
  flags: CopyFlags,
  env: NodeJS.ProcessEnv = process.env,
): CopyAnswer[] {
  const answers: CopyAnswer[] = [];
  const given = givenValues(
    flags.values && fs.readFileSync(flags.values, 'utf8'),
  );
  for (const [component, own] of Object.entries(given)) {
    for (const [name, value] of Object.entries(own)) {
      answers.push({ component, name, use: 'value', value });
    }
  }
  for (const flag of flags['value-from-env'] ?? []) {
    const at = flag.lastIndexOf('=');
    const from = flag.slice(at + 1);
    if (at < 0 || !/^[A-Za-z_]\w*$/.test(from)) {
      throw new Error(
        '--value-from-env takes the name of a variable of this command, not a value: --value-from-env api.STRIPE_KEY=CI_STRIPE_KEY',
      );
    }
    const [component, name] = placeOf(flag.slice(0, at), '--value-from-env');
    const value = env[from];
    if (!value) {
      throw new Error(
        `The environment has no ${from}, which --value-from-env takes ${component}.${name} from.`,
      );
    }
    answers.push({ component, name, use: 'value', value });
  }
  for (const [option, use] of [
    ['same-as-original', 'source'],
    ['leave-empty', 'nothing'],
  ] as const) {
    for (const flag of flags[option] ?? []) {
      const [component, name] = placeOf(flag, `--${option}`);
      answers.push({ component, name, use });
    }
  }
  return answers;
}

const HOURS: Record<string, number> = { h: 1, d: 24 };

export function hoursOf(text: string, option: string): number {
  const [, count, unit] = /^(\d+)([hd])$/.exec(text.trim()) ?? [];
  if (!Number(count)) {
    throw new Error(`${option} takes hours or days: 12h, 3d (got "${text}")`);
  }
  return Number(count) * HOURS[unit];
}

/** `--for` counts from `from`, `--until` says the moment. */
export function endOf(
  flags: { for?: string; until?: string },
  from: Date,
): string | undefined {
  if (flags.for) {
    return new Date(
      from.getTime() + hoursOf(flags.for, '--for') * 3_600_000,
    ).toISOString();
  }
  if (!flags.until) return undefined;
  const until = new Date(flags.until);
  if (Number.isNaN(until.getTime())) {
    throw new Error(
      `--until takes a date and time: --until 2027-01-31T18:00 (got "${flags.until}")`,
    );
  }
  return until.toISOString();
}
