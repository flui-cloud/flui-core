import chalk from 'chalk';
import type { InstanceDefaults } from './instance-settings-input';
import type { Instance, InstancePlan } from './stack-copy-client';

type Shown = Partial<
  Pick<Instance | InstancePlan, 'network' | 'signIn' | 'usedByAnybody'>
>;

const listLines = ({
  addresses = [],
}: Pick<InstanceDefaults['network'], 'addresses'>): string[] =>
  addresses.map(
    ({ address, ports }) =>
      `  ${address.replace(/\/32$/, '')} on ${ports
        .map((p) => (p.protocol === 'UDP' ? `${p.port}/udp` : String(p.port)))
        .join(', ')}`,
  );

/** Nothing for an installation older than the choice. */
export const reachLines = ({
  network,
  signIn,
  usedByAnybody = [],
}: Shown): string[] => [
  ...(network
    ? [`   ${network.means}`, ...listLines(network).map((l) => `   ${l}`)]
    : []),
  ...(signIn === false
    ? [
        chalk.yellow(
          '   Anybody who has one of its addresses can open it, without signing in.',
        ),
        ...usedByAnybody.map((what) =>
          chalk.yellow(`   They use ${what} through it.`),
        ),
      ]
    : []),
];

const life = (h: number) => (h % 24 === 0 ? `${h / 24}d` : `${h}h`);
const MODES: Record<string, string> = {
  open: 'the internet',
  listed: 'only the addresses listed',
  closed: 'nothing',
};

export function defaultsLines(
  name: string,
  defaults: InstanceDefaults | null,
): string[] {
  const { hours, network, signIn } = defaults ?? {};
  return [
    `   Temporary instances of ${chalk.bold(name)}, when nobody says otherwise`,
    '',
    `   Last ${hours ? life(hours) : 'as long as Flui gives them: three days, or less if the limits say so'}.`,
    `   Reach ${network ? (MODES[network.mode] ?? network.mode) : 'the internet, or nothing for a pull request'}, outside of their own applications.`,
    ...(network ? listLines(network).map((l) => `   ${l}`) : []),
    signIn === false
      ? chalk.yellow(
          '   Can be opened by anybody who has an address, without signing in.',
        )
      : '   Ask for a sign-in to Flui at their addresses.',
    '',
    chalk.dim(
      '   With data or a key of the original, and for a pull request of another repository, they reach nothing and ask for a sign-in, whatever is set here. One that shares applications with the stack asks for it too, unless it is asked for with --no-sign-in.',
    ),
  ];
}
