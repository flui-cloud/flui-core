import chalk from 'chalk';
import { formatBytes } from './format-bytes';
import { exactly, moment, placeOf, section } from './stack-copy-words';
import type {
  Instance,
  InstanceDetail,
  RealDataPlan,
} from './stack-copy-client';

const KEY_USES: Record<string, string> = {
  new: 'new: what it protects cannot be read in the copy',
  reencrypt: 'new: the steps of copied data are given the original one, once',
  original: 'the one of the original goes into the copy',
};

const sizeOf = (
  { name, bytes, neededBytes, roomBytes }: RealDataPlan['databases'][number],
  unchecked: string[],
): string =>
  unchecked.includes(name) && !bytes
    ? [
        chalk.yellow('of a size nobody can tell'),
        chalk.dim(`has a volume of ${formatBytes(roomBytes)}`),
      ].join('  ')
    : [
        formatBytes(bytes),
        chalk.dim(
          `needs a volume of ${formatBytes(neededBytes)}, has ${formatBytes(roomBytes)}`,
        ),
      ].join('  ');

/** What `confirm` of a choice is said about. */
const HELD_AS: Record<string, string> = { approximate: 'files' };

/** A copy on another cluster takes data from a backup only, and none of what has no backups. */
const howToTake = ({
  component,
  confirm,
  onlyStopped,
  stopRefused,
  origins = ['live'],
}: RealDataPlan['choices'][number]): string => {
  if (!origins.length) return '';
  if (stopRefused) {
    return `copied only with the original stopped, which it cannot be now: ${stopRefused}`;
  }
  const how = origins.includes('live') ? (confirm ?? 'copy') : 'backup';
  const what = confirm ? `its ${HELD_AS[confirm] ?? confirm}` : 'it';
  const stops = onlyStopped ? ' with --stop-original' : '';
  return `--data ${component}=${how}${stops} takes ${what} along`;
};

/** Whether one can be taken for the copy, unless what was said of its backups says it already. */
const newBackupLines = ({
  component,
  newBackup,
  noBackups,
}: RealDataPlan['choices'][number]): string[] => {
  if (newBackup?.possible) {
    const how = chalk.dim(
      `--data ${component}=backup:new takes a new one first`,
    );
    return [`  ${how}`];
  }
  return newBackup?.reason && newBackup.reason !== noBackups?.reason
    ? [`  no new one: ${newBackup.reason}`]
    : [];
};

type Copied = RealDataPlan['databases'][number];
type Choice = RealDataPlan['choices'][number];

const whatItIs = ({ engine, version, tables }: Copied): string =>
  [
    [engine, version].filter(Boolean).join(' '),
    tables ? `${tables} tables` : '',
  ]
    .filter(Boolean)
    .join(', ');

const cameFrom = (
  { name, backup }: Copied,
  { choices }: RealDataPlan,
): string[] => {
  if (backup) {
    const { takenAt, dataAt } = backup;
    const as = dataAt === takenAt ? '' : `, as it was ${exactly(dataAt)}`;
    return [`  from the backup taken ${exactly(takenAt)}${as}`];
  }
  return choices.some((c) => c.component === name && c.fresh)
    ? ['  from a new backup, taken first']
    : [];
};

const backupLines = (c: Choice): string[] => {
  const shown = (c.backups ?? []).slice(0, 5);
  const older = (c.backups ?? []).length - shown.length;
  const anew = newBackupLines(c);
  if (shown.length) {
    const at = c.moments ? ` or ${c.component}=backup@<moment>` : '';
    const how = chalk.dim(`--data ${c.component}=backup:<id>${at}`);
    return [
      `${chalk.bold(c.component)}  ${how}`,
      ...shown.map(
        (b) =>
          `  ${b.artifactId}  ${exactly(b.takenAt)}${c.moments && !b.moments ? chalk.dim('  only as it was saved') : ''}`,
      ),
      ...(older ? [`  and ${older} older`] : []),
      ...anew,
    ];
  }
  return c.noBackups && c.noBackups.code !== 'not_supported'
    ? [`${chalk.bold(c.component)}  ${c.noBackups.reason}`, ...anew]
    : [];
};

/** What would be copied out of the original, and what becomes of it. */
export function realDataPlanLines(real: RealDataPlan): string[] {
  const empty = real.choices.filter((c) => c.use === 'empty');
  const { uncheckedBackups = [] } = real;
  return [
    ...section(
      'Data of the original',
      real.databases.flatMap((d) => [
        `${chalk.bold(d.name)}  ${whatItIs(d)}, ${sizeOf(d, uncheckedBackups)}`,
        ...cameFrom(d, real),
        d.anonymizedBy.length
          ? `  declared as anonymizing and checked: ${d.anonymizedBy.join(', ')}`
          : chalk.yellow('  no step is declared as anonymizing it'),
      ]),
    ),
    ...section('Backups it can start from', real.choices.flatMap(backupLines)),
    ...section(
      'Not copied, so it starts empty',
      empty.map(
        (c) =>
          `${chalk.bold(c.component)}  ${c.engine}  ${chalk.dim(howToTake(c))}`,
      ),
    ),
    ...section(
      'Keys some of it can only be read with',
      real.dataKeys.map((k) =>
        [chalk.bold(`${k.component}.${k.name}`), KEY_USES[k.use] ?? k.use].join(
          '  ',
        ),
      ),
    ),
    ...section(
      chalk.red('Its data cannot be copied'),
      real.refused.map((r) => `${placeOf(r)}: ${r.reason}`),
    ),
    '',
    ...real.notes.map((note) => `   ${note}`),
    ...(real.stop?.possible
      ? section(
          `With --stop-original ${real.stop.minutes}, files and databases of one moment`,
          real.stop.notes,
        )
      : []),
  ];
}

const CHECKED_BY = 'declared as anonymizing and checked by';

const REAL_STATES: Record<string, string> = {
  waiting: 'not copied yet',
  copying: 'being copied',
  preparing: 'copied, and being prepared',
  ready: 'in use',
  clearing: 'being removed: some of it may still be there',
  cleared: 'removed',
  saved:
    'other data took its place, and what was saved of the copy is still there',
  gone: 'gone: other data took its place',
};

export function realDataLines(
  realData: Instance['realData'],
  reaches = 'It reaches neither the internet nor what the stack shares.',
): string[] {
  if (!realData) return [];
  const { state, copiedAt, databases, notAnonymized, choices = [] } = realData;
  const { originalStopped } = realData;
  const empty = choices.filter((c) => c.use === 'empty');
  const when = copiedAt ? `, copied ${moment(copiedAt)}` : '';
  return section('Data of the original', [
    `${REAL_STATES[state] ?? state}${when}`,
    ...choices
      .filter((c) => c.fresh && !c.takenAt)
      .map((c) => `${chalk.bold(c.component)}  from a new backup`),
    ...choices
      .filter((c) => c.takenAt)
      .map((c) => {
        const as = c.at ? `, as it was ${exactly(c.at)}` : '';
        return `${chalk.bold(c.component)}  from the backup taken ${exactly(c.takenAt)}${as}`;
      }),
    ...databases.map(({ name, checkedBy }) => {
      const by = checkedBy.map((c) => `${c.step} of ${c.component}`).join(', ');
      const said = by ? `  ${CHECKED_BY} ${by}` : '';
      return `${chalk.bold(name)}${said}`;
    }),
    ...(originalStopped
      ? [
          chalk.yellow(
            Date.parse(originalStopped.until) > Date.now()
              ? `The original is stopped for it since ${moment(originalStopped.since)}, and starts again by ${moment(originalStopped.until)}. What keeps files waits until its last program has closed.`
              : `The original was to start again by ${moment(originalStopped.until)}, and part of it may still be stopped. Flui goes on trying. Look at its applications: flui app list`,
          ),
        ]
      : []),
    ...(empty.length
      ? [`Started empty: ${empty.map((c) => c.component).join(', ')}`]
      : []),
    ...(notAnonymized
      ? [
          chalk.yellow(
            'It holds data as it is in the original, names and addresses of people included.',
          ),
        ]
      : []),
    reaches,
  ]);
}

const DATA_WORK: Record<string, string> = {
  copy: 'copying the data of the original',
  verify: 'check of ',
  save: 'saving the data',
  restore: 'putting the saved data back',
  definitions: 'what is set up in it',
};

const DATA_STATES: Record<string, string> = {
  starting: 'starting',
  running: 'running',
  done: 'done',
};

type DataStep = NonNullable<InstanceDetail['data']>['steps'][number];

/** What it printed is said to a person, who may have something to finish. */
const tells = ({ what }: DataStep): boolean =>
  what === 'definitions' || what === 'copy';

const redone = (later: DataStep[], { component, what }: DataStep): boolean =>
  later.some((s) => s.component === component && s.what === what);

/** What was done to its data: all of it that is under way or failed, what is left to a person, and the last that went well. */
export function dataLines({ data }: Pick<InstanceDetail, 'data'>): string[] {
  if (!data) return [];
  const { steps, savedAt, notes } = data;
  const shown = steps.filter(
    (s, i) =>
      s.state !== 'done' ||
      i >= steps.length - 5 ||
      (tells(s) && !!s.log && !redone(steps.slice(i + 1), s)),
  );
  return section('Data', [
    ...shown.flatMap((s) => [
      `${chalk.bold(s.component)}  ${DATA_WORK[s.what] ?? ''}${s.what === 'step' || s.what === 'verify' ? s.name : ''}  ${DATA_STATES[s.state] ?? chalk.red(s.optional ? 'failed, and stopped nothing' : 'failed')}`,
      ...(s.reason ? [`  ${s.reason}`] : []),
      ...((s.state === 'failed' || tells(s)) && s.log
        ? s.log
            .trimEnd()
            .split('\n')
            .slice(-15)
            .map((line) => chalk.dim(`  | ${line}`))
        : []),
    ]),
    ...(savedAt ? [`Saved ${moment(savedAt)}`] : []),
    ...notes,
  ]);
}
