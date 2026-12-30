import { Flags } from '@oclif/core';
import type { StackInstanceDefaultsDto } from '../../../src/modules/stacks/dto/instance-settings.dto';
import { parseEgressPorts } from './egress-view';
import { hoursOf } from './stack-copy-input';

export type InstanceDefaults = StackInstanceDefaultsDto;
type Network = InstanceDefaults['network'];

export const settingsFlags = {
  network: Flags.string({
    options: ['open', 'listed', 'closed'],
    description:
      'What it reaches outside of its own applications: the internet, only the addresses of --allow, or nothing (default: what the stack says, else open)',
  }),
  allow: Flags.string({
    multiple: true,
    helpValue: '198.51.100.7:5432',
    description:
      'With --network listed, an IPv4 address or range it reaches, and on which ports: 198.51.100.7:5432, 198.51.100.0/24:443,8443. It works on addresses, not on names',
  }),
  'sign-in': Flags.boolean({
    allowNo: true,
    description:
      'Whether its addresses ask for a sign-in to Flui. With --no-sign-in anybody can open them, where the limits allow it (default: what the stack says, else they ask)',
  }),
};

export interface SettingsFlags {
  network?: string;
  allow?: string[];
  'sign-in'?: boolean;
}

export function networkIn({
  network,
  allow,
}: SettingsFlags): Network | undefined {
  if (allow && network && network !== 'listed') {
    throw new Error(`--allow goes with --network listed, not ${network}.`);
  }
  if (network === 'listed' && !allow) {
    throw new Error('--network listed needs at least one --allow.');
  }
  if (allow) return { mode: 'listed', addresses: allow.map(listedIn) };
  return network ? { mode: network as Network['mode'] } : undefined;
}

export const settingsIn = (flags: SettingsFlags) => ({
  network: networkIn(flags),
  signIn: flags['sign-in'],
});

function listedIn(text: string): Network['addresses'][number] {
  const at = text.indexOf(':');
  const ports = at > 0 ? parseEgressPorts(text.slice(at + 1)) : [];
  if (!ports.length) {
    throw new Error(
      `--allow takes an address and its ports: 198.51.100.7:5432 (got "${text}")`,
    );
  }
  return { address: text.slice(0, at).trim(), ports };
}

export interface DefaultsFlags extends SettingsFlags {
  for?: string;
  reset?: string[];
}

/** Saving replaces them all, so what was set before is sent again. */
export function nextDefaults(
  now: InstanceDefaults | null,
  flags: DefaultsFlags,
): InstanceDefaults {
  const reset = new Set(flags.reset);
  const { network, signIn } = settingsIn(flags);
  const said = {
    for: flags.for,
    network,
    'sign-in': signIn,
  } as Record<string, unknown>;
  for (const name of reset) {
    if (said[name] !== undefined) {
      throw new Error(`Give --${name} or --reset ${name}, not both.`);
    }
  }
  const kept = reset.has('for') ? undefined : now?.hours;
  const hours = flags.for ? hoursOf(flags.for, '--for') : kept;
  const next = {
    hours,
    network: network ?? (reset.has('network') ? undefined : now?.network),
    signIn: signIn ?? (reset.has('sign-in') ? undefined : now?.signIn),
  };
  return Object.fromEntries(
    Object.entries(next).filter(([, value]) => value != null),
  );
}
