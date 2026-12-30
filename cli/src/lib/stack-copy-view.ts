import chalk from 'chalk';
import {
  untilNow,
  moment,
  stateWords,
  colored,
  versionWords,
  section,
  exactly,
  NOT_SEPARATED,
} from './stack-copy-words';
import { realDataLines, dataLines } from './stack-data-view';
import { lastBackupLines, remainLines } from './stack-removal-view';
import { reachLines } from './instance-settings-view';
import type {
  AddressKey,
  Clone,
  Instance,
  InstanceDetail,
} from './stack-copy-client';

export {
  aboutMinutes,
  cores,
  moment,
  stateWords,
  untilNow,
  versionWords,
} from './stack-copy-words';
export { realDataPlanLines } from './stack-data-view';
export { clonePlanLines, instancePlanLines } from './stack-plan-view';
export {
  lastBackupLines,
  lastBackupPlanLines,
  remainLines,
  removalLines,
} from './stack-removal-view';

/** `asleep` and `fallsAsleepAt` are left out by an installation that has no sleep. */
const sleepLines = ({
  state,
  asleep,
  fallsAsleepAt,
  signIn,
}: Instance): string[] => {
  if (asleep) {
    const why = asleep.by === 'idle' ? ', as nobody was visiting it' : '';
    const runs = asleep.stopped
      ? 'Nothing of it runs'
      : 'Its applications are stopping';
    const wake =
      signIn === false
        ? 'wake it with flui stack instance wake'
        : 'visit one of its addresses to wake it';
    const how =
      state === 'preparing'
        ? 'It is waking up.'
        : `${runs}. Its data is kept: ${wake}.`;
    return [`   Asleep since ${moment(asleep.since)}${why}. ${how}`];
  }
  return fallsAsleepAt
    ? [`   Falls asleep ${moment(fallsAsleepAt)} if nobody visits it`]
    : [];
};

const addressLines = ({ addresses }: Pick<Instance, 'addresses'>): string[] => {
  if (addresses === null) return ['not known yet'];
  return addresses.length
    ? addresses.map((a) => `${chalk.bold(a.component)}  ${a.url}`)
    : ['none: nothing of it answers from outside'];
};

export function addressKeyLines(keys: AddressKey[]): string[] {
  if (!keys.length) return ['', '   No address of it is published now.'];
  return keys.flatMap(({ component, url, cookie, until, reason }) => [
    '',
    `   ${chalk.bold(component)}  ${url}`,
    ...(cookie && until
      ? [`   Until ${moment(until)}`, `   curl -H 'Cookie: ${cookie}' ${url}`]
      : [`   ${chalk.yellow(reason ?? 'It cannot be opened.')}`]),
  ]);
}

/** An older Flui knows only its own end. */
export const goneBy = (i: Pick<Instance, 'expiresAt' | 'goesAwayAt'>): string =>
  i.goesAwayAt ?? i.expiresAt;

const endLine = (i: InstanceDetail): string => {
  if (i.state === 'removed') return `   Removed ${moment(i.removedAt)}`;
  const early =
    goneBy(i) === i.expiresAt ? '' : ', because its pull request is closed';
  const latest = i.latestExpiry && new Date(i.latestExpiry).toLocaleString();
  const most = latest ? chalk.dim(`, at the latest ${latest}`) : '';
  return `   Goes away by itself ${moment(goneBy(i))}${early}${most}`;
};

export function instanceLines(i: InstanceDetail): string[] {
  const gone = i.state === 'removed';
  const key = i.originKey ? `  key ${i.originKey}` : '';
  return [
    '',
    `   ${chalk.bold(i.name)}  ${colored(i.state)}${i.waitingForRoom ? '  waits for a server with room for it' : ''}`,
    `   ${chalk.dim(i.id + key)}`,
    endLine(i),
    ...(gone ? [] : sleepLines(i)),
    ...(i.lastError ? [chalk.red(`   ${i.lastError}`)] : []),
    ...(i.attempt?.trouble
      ? [chalk.yellow(`   ${i.attempt.trouble} Flui is trying again.`)]
      : []),
    ...(gone ? [] : reachLines(i)),
    ...(gone ? [] : section('Addresses', addressLines(i))),
    ...section(
      'Components',
      i.components.map((c) => `${chalk.bold(c.name)}  ${c.status}`),
    ),
    ...section(
      'Another version than the stack ran',
      i.versions.map((v) => `${chalk.bold(v.component)}  ${versionWords(v)}`),
    ),
    ...realDataLines(i.realData),
    ...section(
      'Loaded when it is tried again or brought to other versions',
      waitingBackupLines(i),
    ),
    ...dataLines(i),
    ...lastBackupLines(i),
    ...remainLines(i),
  ];
}

/** What going on with one that stopped would load, and how old that is by now. */
export const waitingBackupLines = ({
  newBackups = [],
}: Pick<InstanceDetail, 'newBackups'>): string[] =>
  newBackups.map(
    (b) =>
      `${chalk.bold(b.component)}  the new backup taken ${exactly(b.takenAt)} (${untilNow(b.takenAt)})`,
  );

const holdsRealData = ({ realData }: Instance): boolean =>
  !!realData &&
  (realData.saved || !['cleared', 'gone', 'waiting'].includes(realData.state));

export function instanceListLines(instances: Instance[]): string[] {
  return [
    chalk.dim(
      `   ${'NAME'.padEnd(30)} ${'CODE'.padEnd(8)} ${'STATE'.padEnd(23)} ${'GOES AWAY'.padEnd(12)} ADDRESS`,
    ),
    ...instances.map((i) => {
      const end = i.state === 'removed' ? '-' : untilNow(goneBy(i));
      const address = i.addresses?.map((a) => a.url).join(', ') || '-';
      const key = i.originKey ? chalk.dim(`  key ${i.originKey}`) : '';
      return `   ${i.name.padEnd(30)} ${i.code.padEnd(8)} ${colored(i.state, stateWords(i.state).padEnd(23))} ${end.padEnd(12)} ${address}${key}${holdsRealData(i) ? chalk.yellow('  real data') : ''}`;
    }),
  ];
}

const CLONE_STATES: Record<string, string> = {
  making: 'being made',
  failed: 'stopped',
  needs_check: 'stopped: its data needs a check',
  leaving: 'being removed',
};

export function cloneLines(c: Clone): string[] {
  const state = c.state ? (CLONE_STATES[c.state] ?? c.state) : 'done';
  const of = c.copyOf ? chalk.dim(`  a copy of ${c.copyOf}`) : '';
  return [
    '',
    `   ${chalk.bold(c.name)}  ${c.state === 'failed' || c.state === 'needs_check' ? chalk.red(state) : state}${of}`,
    `   ${chalk.dim(c.stackId)}`,
    ...(c.error ? [chalk.red(`   ${c.error}`)] : []),
    ...(c.trouble
      ? [chalk.yellow(`   ${c.trouble} Flui is trying again.`)]
      : []),
    ...(c.reachesOriginal ? [NOT_SEPARATED()] : []),
    ...section(
      'Components',
      c.components.map((a) => `${chalk.bold(a.name)}  ${a.status}`),
    ),
    ...realDataLines(
      c.realData,
      'Once the copy runs, its network is the one of its project.',
    ),
    ...(c.steps?.length
      ? dataLines({
          data: {
            steps: c.steps,
            savedAt: null,
            saveMinutes: null,
            restoreMinutes: null,
            notKept: [],
            notes: [],
          },
        })
      : []),
  ];
}

/** It counts applications that run, so while data is copied it says nothing yet. */
const percent = (progress: number, waitingFor?: string[]): string =>
  progress ? `: ${progress}%${waiting(waitingFor)}` : waiting(waitingFor);

export const cloneProgress = (c: Clone): string =>
  c.state === 'leaving'
    ? `Removing ${c.name}`
    : `Making ${c.name}${percent(c.progress, c.waitingFor)}`;

export const instanceProgress = (i: InstanceDetail): string => {
  if (i.state === 'removing') return `Removing ${i.name}`;
  if (i.waitingForRoom) {
    return `${i.name} waits for a server with room for it`;
  }
  return `${i.asleep ? 'Waking' : 'Preparing'} ${i.name}${percent(i.attempt?.progress ?? 0, i.attempt?.waitingFor)}`;
};

const waiting = (list: string[] | undefined): string =>
  list?.length ? `, waiting for ${list.join(', ')}` : '';
