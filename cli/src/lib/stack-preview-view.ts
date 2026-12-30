import chalk from 'chalk';
import type {
  ForksPlan,
  Previews,
  PreviewsPlan,
  SavedForks,
  SavedPreviews,
} from './stack-preview-client';
import { SWITCHES } from './stack-preview-input';
import { moment } from './stack-copy-view';

type Settings = Pick<
  Previews,
  | (typeof SWITCHES)[number]
  | 'hours'
  | 'removeAfterHours'
  | 'clusterId'
  | 'onForcePush'
  | 'lastBackup'
>;

export type NameOfCluster = (id: string) => string;
const asIs: NameOfCluster = (id) => id;

const DOES: Record<(typeof SWITCHES)[number], string> = {
  create: 'Make an instance when a pull request is opened',
  update: 'Bring it to every new commit',
  remove: 'Remove it when the pull request is closed',
  recreate: 'Make it again when the pull request is reopened',
  comment: 'Say how it is in a comment on the pull request',
};

const WORKFLOW: Record<string, string> = {
  installed: 'set up',
  missing: 'not set up',
  not_possible: 'not possible',
};

const STATES: Record<string, string> = {
  watched: 'nothing to do now',
  building: 'being built',
  waiting: 'waiting',
  stopped: 'stopped',
  closed: 'closed',
  not_followed: 'not followed any more',
};

const section = (title: string, lines: string[]): string[] =>
  lines.length ? ['', `   ${title}`, ...lines.map((l) => `     ${l}`)] : [];
const place = (v: { component: string; variable?: string; field?: string }) =>
  `${v.component}.${v.variable ?? v.field}`;

const fileLines = (yaml?: string | null): string[] =>
  yaml
    ? yaml
        .trimEnd()
        .split('\n')
        .map((line) => chalk.dim(`  | ${line}`))
    : [];

function settingLines(s: Settings, named: NameOfCluster): string[] {
  return [
    ...SWITCHES.map(
      (name) =>
        `   ${s[name] ? chalk.green('on ') : chalk.dim('off')}  ${name === 'remove' && s.removeAfterHours ? `Remove it ${s.removeAfterHours} hours after the pull request is closed` : DOES[name]}`,
    ),
    `   Each lasts ${s.hours ? `${s.hours} hours` : 'as long as any temporary instance'} and runs on ${s.clusterId ? `cluster ${named(s.clusterId)}` : 'the cluster of the stack'}.`,
    ...(s.onForcePush === 'recreate'
      ? [
          '   When the history of a pull request is rewritten, the data in its instance is thrown away and made again.',
        ]
      : []),
    ...(s.lastBackup
      ? [
          '   Its PostgreSQL and MariaDB databases are backed up before Flui removes it by itself, and kept 30 days.',
        ]
      : []),
  ];
}

export function previewLines(
  name: string,
  p: Previews,
  named: NameOfCluster = asIs,
): string[] {
  return [
    '',
    `   Pull requests of ${chalk.bold(name)}`,
    '',
    ...settingLines(p, named),
    `   Pull requests from forks ${p.forks ? `run on cluster ${named(p.forks.clusterId)}` : 'are refused'}.`,
    ...(p.problem ? ['', chalk.yellow(`   ${p.problem}`)] : []),
    ...section(
      'Components',
      p.components.flatMap((c) => [
        `${chalk.bold(c.component)}  ${WORKFLOW[c.workflow] ?? c.workflow}${c.repository ? `  ${c.repository}` : ''}`,
        ...(c.reason ? [`  ${c.reason}`] : []),
      ]),
    ),
    ...section(
      'Pull requests',
      p.pullRequests.flatMap((r) => [
        `${chalk.bold(`${r.repository}#${r.number}`)}${r.fork ? ' (from a fork)' : ''}  ${r.state === 'stopped' ? chalk.red(STATES.stopped) : (STATES[r.state] ?? r.state)}${r.state === 'closed' && r.goesAwayAt ? `, goes away ${moment(new Date(r.goesAwayAt).toISOString())}` : ''}  ${chalk.dim(r.commit.slice(0, 7))}${r.instanceId ? `  instance ${r.instanceId}` : ''}`,
        ...(r.note ? r.note.split('\n').map((line) => `  ${line}`) : []),
      ]),
    ),
  ];
}

export function previewPlanLines(
  name: string,
  plan: PreviewsPlan,
  { files }: { files: boolean },
  named: NameOfCluster = asIs,
): string[] {
  return [
    '',
    `   Pull requests of ${chalk.bold(name)} would be handled like this`,
    '',
    ...settingLines(plan, named),
    ...section(
      'Added to the repositories',
      plan.adds.flatMap((a) => [
        `${chalk.bold(a.component)}  ${a.path} on ${a.branch} of ${a.repository}`,
        `  with the secrets ${a.secrets.join(', ')}`,
        ...(files ? fileLines(a.workflowYaml) : []),
      ]),
    ),
    ...section(
      'Taken out of the repositories',
      plan.takesAway.flatMap((a) => [
        `${chalk.bold(a.component)}  ${a.path} on ${a.branch} of ${a.repository}`,
        `  with the secrets ${a.secrets.join(', ')}`,
      ]),
    ),
    ...section(
      'Whoever can open a pull request can read these values',
      plan.copiedAsIs.map(place),
    ),
    ...section(
      'Points outside the stack: the instances go without the variables',
      plan.toConfirm.map(place),
    ),
    ...section(
      'The instances go without',
      plan.needed.map((n) => `${chalk.bold(place(n))}  ${n.reason}`),
    ),
    ...(plan.notes.length ? [''] : []),
    ...plan.notes.map((note) => `   ${note}`),
    ...removedNowLines('Removed once this is saved', plan),
    ...section(
      chalk.red('Refused'),
      plan.blocked.map((b) => b.message),
    ),
  ];
}

export function savedPreviewLines(
  name: string,
  saved: SavedPreviews,
  named: NameOfCluster = asIs,
): string[] {
  return [
    ...savedForkLines(name, saved, named),
    ...(saved.notes.length ? [''] : []),
    ...saved.notes.map((note) => `   ${note}`),
    ...removedNowLines('Being removed', saved),
  ];
}

/** An older Flui does not say whether they are backed up. */
function removedNowLines(
  title: string,
  { removesNow }: Pick<PreviewsPlan, 'removesNow'>,
): string[] {
  return section(
    title,
    (removesNow ?? []).map((r) => {
      const why = r.notBackedUpBecause ? `: ${r.notBackedUpBecause}` : '';
      const without =
        r.backedUp === false ? chalk.yellow(`  not backed up${why}`) : '';
      const kept = r.backedUp ? '  backed up first' : without;
      return `${chalk.bold(`${r.repository}#${r.number}`)}${r.name ? `  ${r.name}` : ''}${kept}`;
    }),
  );
}

export function savedForkLines(
  name: string,
  saved: SavedForks,
  named: NameOfCluster = asIs,
): string[] {
  return [
    ...previewLines(name, saved, named),
    ...section(
      'Done in the repositories',
      saved.changed.flatMap((c) => [
        `${chalk.bold(c.component)}  ${c.pullRequestUrl ? `counts once somebody merges ${c.pullRequestUrl}` : 'done'}`,
        ...c.left.map((left) => chalk.yellow(`  still there: ${left}`)),
      ]),
    ),
  ];
}

export function forkPlanLines(
  name: string,
  plan: ForksPlan,
  { files }: { files: boolean },
): string[] {
  return [
    '',
    `   Pull requests from forks of ${chalk.bold(name)} would run on cluster ${plan.clusterName ?? plan.clusterId}`,
    ...section('What Flui sees to', plan.protects),
    ...section(
      chalk.yellow('What it does not protect you from'),
      plan.doesNotProtect,
    ),
    ...section(chalk.yellow('To do for it to work'), plan.needs ?? []),
    ...section(chalk.yellow('Found on that cluster'), plan.found),
    ...section(
      'Added to the repositories',
      plan.adds.flatMap((a) => [
        `${chalk.bold(a.component)}  ${a.path} on ${a.branch} of ${a.repository}`,
        ...(files ? fileLines(a.workflowYaml) : []),
      ]),
    ),
    ...section(
      chalk.red('Refused'),
      plan.blocked.map((b) => b.message),
    ),
  ];
}
