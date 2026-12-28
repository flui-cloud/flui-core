import {
  ListedAddress,
  asRange,
} from '../../infrastructure/egress/listed-addresses.core';
import type { InstanceData } from '../data/instance-data.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';

/** `open`: the internet. `listed`: only the addresses named. `closed`: neither. */
export const NETWORK_MODES = ['open', 'listed', 'closed'] as const;

export interface InstanceNetwork {
  mode: (typeof NETWORK_MODES)[number];
  addresses?: ListedAddress[];
}

/** What was chosen for one when it was made. Written with its row and never changed: nothing else decides who may open it. */
export interface InstanceSettings {
  network?: InstanceNetwork;
  /** False only where somebody asked for addresses anybody may open. */
  signIn?: false;
  /** What anybody who opens it uses through it, in words. Only with `signIn` false. */
  through?: string[];
}

/** What the instances of a stack start from. */
export interface InstanceDefaults {
  hours?: number;
  network?: InstanceNetwork;
  signIn?: boolean;
}

type Made = Pick<StackInstanceEntity, 'settings' | 'realData' | 'origin'>;

const holdsWhatIsNotItsOwn = ({ realData, origin }: Made): boolean =>
  !!realData || !!origin?.pullRequest?.fork;

/** Null when nothing was chosen, and what runs in it decides. */
export function chosenNetwork(instance: Made): InstanceNetwork | null {
  const { network } = instance.settings ?? {};
  if (!network) return null;
  return holdsWhatIsNotItsOwn(instance) ? { mode: 'closed' } : network;
}

/** The only answer to whether an address of an instance may go without a sign-in. */
export const opensToAnybody = (instance: Made | null | undefined): boolean =>
  instance?.settings?.signIn === false && !holdsWhatIsNotItsOwn(instance);

/** It was asked for, and the instance went on without. */
export const realDataNeverCame = (
  realData: StackInstanceEntity['realData'],
  data: Pick<InstanceData, 'neverCame'> | null | undefined,
): boolean => !!realData && data?.neverCame === realData.generation;

/** As it is now. `neverCame` is what `realDataNeverCame` says of it. */
export function networkNow(
  instance: Made & Pick<StackInstanceEntity, 'versions'>,
  neverCame = false,
): InstanceNetwork {
  const chosen = chosenNetwork(instance);
  if (chosen) return chosen;
  const kept =
    !!instance.origin?.keptClosed ||
    (holdsWhatIsNotItsOwn(instance) && !neverCame) ||
    instance.versions.some((v) => v.from === 'pull_request');
  return { mode: kept ? 'closed' : 'open' };
}

export function networkMeans(
  { mode }: InstanceNetwork,
  { withOriginal = false }: { withOriginal?: boolean } = {},
): string {
  if (mode === 'open') {
    return 'This instance can reach the internet, including production services that have a public address.';
  }
  const shared = withOriginal ? '' : ' and of what its stack shares with it';
  return mode === 'listed'
    ? `Outside of its own applications${shared}, this instance reaches only the addresses listed, on the ports given. It can still look names up.`
    : `This instance reaches nothing outside of its own applications${shared}. It can still look names up.`;
}

/** What an instance uses together with its stack, or in place of that: it is real, and so is what is done to it. */
export const sharedThrough = (
  shared: Array<{ name: string }>,
  choices: StackInstanceEntity['dependencyChoices'] | undefined,
): string[] =>
  shared.map(({ name }) =>
    choices?.some((c) => c.name === name)
      ? `what was chosen for ${JSON.stringify(name)}`
      : `${JSON.stringify(name)} of the original`,
  );

const list = new Intl.ListFormat('en-GB');
export const inWords = (names: string[]): string => list.format(names);

export const usedThrough = (through: string[]): string =>
  `Anybody who opens it uses ${inWords(through)} through it.`;

/** Whether one is open when nobody says. Its stack does not say it for one that shares applications: whoever comes would use those too. */
export const opensUnasked = (
  defaults: InstanceDefaults | null | undefined,
  shares: string[],
): boolean => defaults?.signIn === false && !shares.length;

/** What is used through it now by whoever opens it, without a sign-in. */
export const usedByAnybody = (instance: Made): string[] =>
  opensToAnybody(instance) ? (instance.settings.through ?? []) : [];

/** Whether a body asks for addresses anybody may open, as an agent is asked about before it is checked. */
export function asksToOpen(body: unknown): boolean {
  const said = (body as { signIn?: unknown } | null | undefined)?.signIn;
  return said != null && said !== true;
}

export const sameNetwork = (a: InstanceNetwork, b: InstanceNetwork): boolean =>
  asText(a) === asText(b);

const asText = ({ mode, addresses = [] }: InstanceNetwork): string =>
  [
    mode,
    ...addresses
      .map(
        ({ address, ports }) =>
          `${asRange(address.trim())} ${ports
            .map((p) => `${p.port}/${p.protocol}`)
            .sort((x, y) => x.localeCompare(y))
            .join()}`,
      )
      .sort((x, y) => x.localeCompare(y)),
  ].join('\n');

/** What of an instance leaves neither its network nor its sign-in to choose. */
export const CLOSED_BECAUSE = ['data', 'fork', 'key'] as const;
export type ClosedBecause = (typeof CLOSED_BECAUSE)[number];

interface HeldIn {
  realData: boolean;
  fork: boolean;
  carriesKeys: boolean;
}

export function closedBecause({
  realData,
  fork,
  carriesKeys,
}: HeldIn): ClosedBecause | null {
  if (realData) return 'data';
  if (fork) return 'fork';
  return carriesKeys ? 'key' : null;
}

const IN_WORDS: Record<ClosedBecause, string> = {
  data: 'it holds data of the original',
  fork: 'it runs code of another repository',
  key: 'it is given a key of the original',
};

/** Why neither can be chosen for this one, or null. */
export function keptIn(what: HeldIn): string | null {
  const why = closedBecause(what);
  return why && IN_WORDS[why];
}
