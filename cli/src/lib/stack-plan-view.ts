import chalk from 'chalk';
import {
  mib,
  cores,
  moment,
  versionWords,
  placeOf,
  section,
  NOT_SEPARATED,
} from './stack-copy-words';
import { realDataPlanLines } from './stack-data-view';
import { reachLines } from './instance-settings-view';
import type {
  ClonePlan,
  CloneWithDataPlan,
  InstancePlan,
  InstanceWithDataPlan,
  RealDataPlan,
} from './stack-copy-client';

const inBold = (component: string, name: string) =>
  chalk.bold(`${component}.${name}`);
const names = (list: Array<{ component: string; variable: string }>) =>
  list.map((v) => `${v.component}.${v.variable}`).join(', ');

const ROOM: Record<string, string> = {
  now: 'there is room for it now',
  new_server:
    'there is no room for it now: it waits for a server, which may be added and paid for',
  none: 'there is no room for it',
};

const COPIED = 'with the data of the original';
const startOf = ({
  startsWith,
  volumes,
}: (ClonePlan | InstancePlan)['creates'][number]): string =>
  startsWith ?? `starts without data: ${volumes.join(', ')}`;

/** What a copy would be, whether it is temporary or permanent. */
function copyLines(
  plan: ClonePlan | InstancePlan,
  real?: RealDataPlan,
): string[] {
  const filled = new Set(real?.databases.map((d) => d.name));
  const { cpuMillicores, memoryMi, storageMi } = plan.need;
  const room = plan.room ? `: ${ROOM[plan.room] ?? plan.room}` : '';
  return [
    ...section(
      'Copied',
      plan.creates.flatMap((c) => [
        `${chalk.bold(c.name)}  ${c.title}  ${chalk.dim(versionWords({ from: c.from, ref: c.version }))}`,
        ...(c.volumes.length || c.startsWith
          ? [`  ${filled.has(c.name) ? COPIED : startOf(c)}`]
          : []),
        ...(c.scheduledJobs.length
          ? [`  scheduled jobs switched off: ${c.scheduledJobs.join(', ')}`]
          : []),
        ...c.addresses.map((address) => `  https://${address}`),
      ]),
    ),
    ...section(
      'Used together with the original',
      plan.shares.map((s) => `${chalk.bold(s.name)}  ${s.uses}`),
    ),
    ...section(
      'Replaced: passwords and keys made anew',
      plan.generated.length ? [names(plan.generated)] : [],
    ),
    ...section(
      'Left empty until somebody gives a value',
      plan.needed.map((n) => `${inBold(n.component, n.variable)}  ${n.reason}`),
    ),
    ...section(
      'Points outside the stack, to confirm',
      plan.toConfirm.map(
        (c) =>
          `${inBold(c.component, c.variable ?? c.field)}${c.required ? chalk.red('  has to be answered first') : '  left out until it is answered'}`,
      ),
    ),
    ...section(
      'The same value as the original',
      plan.copiedAsIs.length ? [names(plan.copiedAsIs)] : [],
    ),
    ...section(
      'Filled in with its own address',
      plan.afterAddress.length ? [names(plan.afterAddress)] : [],
    ),
    ...section(chalk.red('Refused'), [
      ...plan.refused.map((r) => `${placeOf(r)}: ${r.reason}`),
      ...plan.taken.map((name) => `The name ${name} is taken.`),
      ...plan.blocked.map((b) => b.message),
    ]),
    '',
    `   Needs ${cores(cpuMillicores)}, ${mib(memoryMi)} of memory and ${mib(storageMi)} of storage${room}.`,
    ...(plan.closedNetwork && !real
      ? [
          '   It is given a key of the original, so it does not reach the internet.',
        ]
      : []),
    ...plan.notes.map((note) => `   ${note}`),
  ];
}

const verdict = (plan: { possible: boolean }): string[] => [
  '',
  plan.possible
    ? '   Nothing has been made yet.'
    : chalk.red(
        '   It cannot be made until what is refused or has to be answered is solved.',
      ),
];

export function instancePlanLines(
  name: string,
  plan: InstancePlan | InstanceWithDataPlan,
): string[] {
  const real = 'realData' in plan ? plan.realData : undefined;
  if (plan.existingInstanceId) {
    return [
      '',
      '   There is an instance for this key already: asking gives that one back, and makes nothing.',
      `   ${chalk.dim(plan.existingInstanceId)}`,
    ];
  }
  const { counted, limits } = plan;
  return [
    '',
    `   A temporary instance of ${chalk.bold(name)}, ${real ? 'with its real data' : 'without data'}`,
    ...copyLines(plan, real),
    ...(real ? realDataPlanLines(real) : []),
    ...reachLines(plan),
    `   Temporary instances now: ${counted.stack} of ${limits.perStack} for this stack, ${counted.project} of ${limits.perProject} for the project, ${counted.installation} of ${limits.perInstallation} here.`,
    `   It goes away by itself: ${moment(plan.expiresAt)}.`,
    ...verdict(plan),
  ];
}

export function clonePlanLines(
  name: string,
  copy: string,
  where: string,
  plan: ClonePlan | CloneWithDataPlan,
): string[] {
  const real = 'realData' in plan ? plan.realData : undefined;
  return [
    '',
    `   A permanent copy of ${chalk.bold(name)} called ${chalk.bold(copy)}, ${where}, ${real ? 'with its real data' : 'without data'}`,
    ...copyLines(plan, real),
    ...(real ? realDataPlanLines(real) : []),
    ...(plan.reachesOriginal ? [NOT_SEPARATED()] : []),
    ...verdict(plan),
  ];
}
