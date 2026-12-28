import chalk from 'chalk';
import { formatBytes } from './format-bytes';
import { reachLines } from './instance-settings-view';
import type {
  AddressKey,
  Clone,
  ClonePlan,
  CloneWithDataPlan,
  Instance,
  InstanceDetail,
  InstancePlan,
  InstanceRemoval,
  InstanceWithDataPlan,
  RealDataPlan,
} from './stack-copy-client';

const mib = (count: number) => formatBytes(count * 1024 * 1024);
export const cores = (millicores: number) => `${millicores / 1000} CPU`;
const names = (list: Array<{ component: string; variable: string }>) =>
  list.map((v) => `${v.component}.${v.variable}`).join(', ');

export function untilNow(iso: string, now = new Date()): string {
  const minutes = Math.round((Date.parse(iso) - now.getTime()) / 60_000);
  const away = Math.abs(minutes);
  const [d, h, m] = [
    Math.floor(away / 1440),
    Math.floor((away % 1440) / 60),
    away % 60,
  ];
  const text = d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
  return minutes < 0 ? `${text} ago` : `in ${text}`;
}

export const moment = (iso: string): string =>
  `${new Date(iso).toLocaleString()} (${untilNow(iso)})`;

const STATES: Record<string, string> = {
  requested: 'requested',
  preparing: 'being prepared',
  ready: 'ready',
  asleep: 'asleep',
  failed: 'failed',
  needs_check: 'its data needs a check',
  removing: 'being removed',
  removal_blocked: 'removal blocked',
  abandoned: 'removal given up',
  removed: 'removed',
};
export const stateWords = (state: string): string => STATES[state] ?? state;

const colored = (state: string, text = stateWords(state)): string => {
  if (state === 'ready') return chalk.green(text);
  if (['failed', 'needs_check', 'removal_blocked'].includes(state)) {
    return chalk.red(text);
  }
  return text;
};

const FROM: Record<string, string> = {
  current: 'as it runs now',
  branch: 'branch',
  tag: 'tag',
  commit: 'commit',
  pull_request: 'pull request',
  artifact: 'image',
};
export const versionWords = ({ from, ref }: { from: string; ref: string }) =>
  `${FROM[from] ?? from}${ref ? ` ${ref}` : ''}`;

const ROOM: Record<string, string> = {
  now: 'there is room for it now',
  new_server:
    'there is no room for it now: it waits for a server, which may be added and paid for',
  none: 'there is no room for it',
};

const section = (title: string, lines: string[]): string[] =>
  lines.length ? ['', `   ${title}`, ...lines.map((l) => `     ${l}`)] : [];

/** What a copy would be, whether it is temporary or permanent. */
function copyLines(
  plan: ClonePlan | InstancePlan,
  real?: RealDataPlan,
): string[] {
  const filled = new Set(real?.databases.map((d) => d.name));
  return [
    ...section(
      'Copied',
      plan.creates.flatMap((c) => [
        `${chalk.bold(c.name)}  ${c.title}  ${chalk.dim(versionWords({ from: c.from, ref: c.version }))}`,
        ...(c.volumes.length || c.startsWith
          ? [
              filled.has(c.name)
                ? '  with the data of the original'
                : `  ${c.startsWith ?? `starts without data: ${c.volumes.join(', ')}`}`,
            ]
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
      plan.needed.map(
        (n) => `${chalk.bold(`${n.component}.${n.variable}`)}  ${n.reason}`,
      ),
    ),
    ...section(
      'Points outside the stack, to confirm',
      plan.toConfirm.map(
        (c) =>
          `${chalk.bold(`${c.component}.${c.variable ?? c.field}`)}${c.required ? chalk.red('  has to be answered first') : '  left out until it is answered'}`,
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
      ...plan.refused.map(
        (r) =>
          `${chalk.bold(r.component)}${r.field ? `, ${r.field}` : ''}: ${r.reason}`,
      ),
      ...plan.taken.map((name) => `The name ${name} is taken.`),
      ...plan.blocked.map((b) => b.message),
    ]),
    '',
    `   Needs ${cores(plan.need.cpuMillicores)}, ${mib(plan.need.memoryMi)} of memory and ${mib(plan.need.storageMi)} of storage${plan.room ? `: ${ROOM[plan.room] ?? plan.room}` : ''}.`,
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

const KEY_USES: Record<string, string> = {
  new: 'new: what it protects cannot be read in the copy',
  reencrypt: 'new: the steps of copied data are given the original one, once',
  original: 'the one of the original goes into the copy',
};

/** With its zone and to the last digit: written back as it is read, it is the same one. */
const exactly = (at: string) => at.replace(/\.000Z$/, 'Z');

const sizeOf = (
  { name, bytes, neededBytes, roomBytes }: RealDataPlan['databases'][number],
  unchecked: string[],
): string =>
  unchecked.includes(name) && !bytes
    ? `${chalk.yellow('of a size nobody can tell')}  ${chalk.dim(`has a volume of ${formatBytes(roomBytes)}`)}`
    : `${formatBytes(bytes)}  ${chalk.dim(`needs a volume of ${formatBytes(neededBytes)}, has ${formatBytes(roomBytes)}`)}`;

/** What `confirm` of a choice is said about. */
const HELD_AS: Record<string, string> = { approximate: 'files' };

/** A copy on another cluster takes data from a backup only, and none of what has no backups. */
const howToTake = ({
  component,
  confirm,
  origins = ['live'],
}: RealDataPlan['choices'][number]): string => {
  if (!origins.length) return '';
  const how = origins.includes('live') ? (confirm ?? 'copy') : 'backup';
  return `--data ${component}=${how} takes ${confirm ? `its ${HELD_AS[confirm] ?? confirm}` : 'it'} along`;
};

/** Whether one can be taken for the copy, unless what was said of its backups says it already. */
const newBackupLines = ({
  component,
  newBackup,
  noBackups,
}: RealDataPlan['choices'][number]): string[] => {
  if (newBackup?.possible) {
    return [
      `  ${chalk.dim(`--data ${component}=backup:new takes a new one first`)}`,
    ];
  }
  return newBackup?.reason && newBackup.reason !== noBackups?.reason
    ? [`  no new one: ${newBackup.reason}`]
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
        `${chalk.bold(d.name)}  ${d.engine}${d.version ? ` ${d.version}` : ''}, ${d.tables ? `${d.tables} tables, ` : ''}${sizeOf(d, uncheckedBackups)}`,
        ...(d.backup
          ? [
              `  from the backup taken ${exactly(d.backup.takenAt)}${d.backup.dataAt === d.backup.takenAt ? '' : `, as it was ${exactly(d.backup.dataAt)}`}`,
            ]
          : real.choices.some((c) => c.component === d.name && c.fresh)
            ? ['  from a new backup, taken first']
            : []),
        d.anonymizedBy.length
          ? `  declared as anonymizing and checked: ${d.anonymizedBy.join(', ')}`
          : chalk.yellow('  no step is declared as anonymizing it'),
      ]),
    ),
    ...section(
      'Backups it can start from',
      real.choices.flatMap((c) => {
        const shown = (c.backups ?? []).slice(0, 5);
        const older = (c.backups ?? []).length - shown.length;
        const anew = newBackupLines(c);
        return shown.length
          ? [
              `${chalk.bold(c.component)}  ${chalk.dim(`--data ${c.component}=backup:<id>${c.moments ? ` or ${c.component}=backup@<moment>` : ''}`)}`,
              ...shown.map(
                (b) =>
                  `  ${b.artifactId}  ${exactly(b.takenAt)}${c.moments && !b.moments ? chalk.dim('  only as it was saved') : ''}`,
              ),
              ...(older ? [`  and ${older} older`] : []),
              ...anew,
            ]
          : c.noBackups && c.noBackups.code !== 'not_supported'
            ? [`${chalk.bold(c.component)}  ${c.noBackups.reason}`, ...anew]
            : [];
      }),
    ),
    ...section(
      'Not copied, so it starts empty',
      empty.map(
        (c) =>
          `${chalk.bold(c.component)}  ${c.engine}  ${chalk.dim(howToTake(c))}`,
      ),
    ),
    ...section(
      'Keys some of it can only be read with',
      real.dataKeys.map(
        (k) =>
          `${chalk.bold(`${k.component}.${k.name}`)}  ${KEY_USES[k.use] ?? k.use}`,
      ),
    ),
    ...section(
      chalk.red('Its data cannot be copied'),
      real.refused.map(
        (r) =>
          `${chalk.bold(r.component)}${r.field ? `, ${r.field}` : ''}: ${r.reason}`,
      ),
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

const NOT_SEPARATED = () =>
  chalk.yellow(
    '   Nothing separates the networks of the copy and the original: each can reach the other.',
  );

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

/** `asleep` and `fallsAsleepAt` are left out by an installation that has no sleep. */
const sleepLines = ({
  state,
  asleep,
  fallsAsleepAt,
  signIn,
}: Instance): string[] => {
  if (asleep) {
    const why = asleep.by === 'idle' ? ', as nobody was visiting it' : '';
    const how =
      state === 'preparing'
        ? 'It is waking up.'
        : `${asleep.stopped ? 'Nothing of it runs' : 'Its applications are stopping'}. Its data is kept: ${signIn === false ? 'wake it with flui stack instance wake' : 'visit one of its addresses to wake it'}.`;
    return [`   Asleep since ${moment(asleep.since)}${why}. ${how}`];
  }
  return fallsAsleepAt
    ? [`   Falls asleep ${moment(fallsAsleepAt)} if nobody visits it`]
    : [];
};

const addressLines = (i: Pick<Instance, 'addresses'>): string[] =>
  i.addresses === null
    ? ['not known yet']
    : i.addresses.length
      ? i.addresses.map((a) => `${chalk.bold(a.component)}  ${a.url}`)
      : ['none: nothing of it answers from outside'];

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

export function instanceLines(i: InstanceDetail): string[] {
  const gone = i.state === 'removed';
  return [
    '',
    `   ${chalk.bold(i.name)}  ${colored(i.state)}${i.waitingForRoom ? '  waits for a server with room for it' : ''}`,
    `   ${chalk.dim(`${i.id}${i.originKey ? `  key ${i.originKey}` : ''}`)}`,
    gone
      ? `   Removed ${moment(i.removedAt)}`
      : `   Goes away by itself ${moment(goneBy(i))}${goneBy(i) === i.expiresAt ? '' : ', because its pull request is closed'}${i.latestExpiry ? chalk.dim(`, at the latest ${new Date(i.latestExpiry).toLocaleString()}`) : ''}`,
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

function realDataLines(
  realData: Instance['realData'],
  reaches = 'It reaches neither the internet nor what the stack shares.',
): string[] {
  if (!realData) return [];
  const { state, copiedAt, databases, notAnonymized, choices = [] } = realData;
  const { originalStopped } = realData;
  const empty = choices.filter((c) => c.use === 'empty');
  return section('Data of the original', [
    `${REAL_STATES[state] ?? state}${copiedAt ? `, copied ${moment(copiedAt)}` : ''}`,
    ...choices
      .filter((c) => c.fresh && !c.takenAt)
      .map((c) => `${chalk.bold(c.component)}  from a new backup`),
    ...choices
      .filter((c) => c.takenAt)
      .map(
        (c) =>
          `${chalk.bold(c.component)}  from the backup taken ${exactly(c.takenAt)}${c.at ? `, as it was ${exactly(c.at)}` : ''}`,
      ),
    ...databases.map(
      (d) =>
        `${chalk.bold(d.name)}${d.checkedBy.length ? `  declared as anonymizing and checked by ${d.checkedBy.map((c) => `${c.step} of ${c.component}`).join(', ')}` : ''}`,
    ),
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

export const aboutMinutes = (minutes: number): string =>
  `about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;

/** What was done to its data: all of it that is under way or failed, and the last that went well. */
function dataLines({ data }: Pick<InstanceDetail, 'data'>): string[] {
  if (!data) return [];
  const { steps, savedAt, notes } = data;
  const shown = steps.filter(
    (s, i) => s.state !== 'done' || i >= steps.length - 5,
  );
  return section('Data', [
    ...shown.flatMap((s) => [
      `${chalk.bold(s.component)}  ${DATA_WORK[s.what] ?? ''}${s.what === 'step' || s.what === 'verify' ? s.name : ''}  ${DATA_STATES[s.state] ?? chalk.red(`failed${s.optional ? ', and stopped nothing' : ''}`)}`,
      ...(s.reason ? [`  ${s.reason}`] : []),
      ...((s.state === 'failed' || ['definitions', 'copy'].includes(s.what)) &&
      s.log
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

export function remainLines({ remains }: Pick<Instance, 'remains'>): string[] {
  return section(
    'Still there',
    remains.map(
      (r) =>
        `${r.kind} ${chalk.bold(r.name)}${r.where ? ` (${r.where})` : ''}${r.reason ? `: ${r.reason}` : ''}${r.leftToYou ? chalk.yellow('  Flui does not remove it: that is left to you') : ''}`,
    ),
  );
}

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
      return `   ${i.name.padEnd(30)} ${i.code.padEnd(8)} ${colored(i.state, stateWords(i.state).padEnd(23))} ${end.padEnd(12)} ${address}${i.originKey ? chalk.dim(`  key ${i.originKey}`) : ''}${holdsRealData(i) ? chalk.yellow('  real data') : ''}`;
    }),
  ];
}

export function removalLines(name: string, r: InstanceRemoval): string[] {
  return [
    '',
    `   Removing ${chalk.bold(name)} takes away`,
    ...section(
      'Applications',
      r.applications.map((a) => a.name),
    ),
    ...section(
      'Databases',
      r.databases.map((d) => `${d.name}${d.engine ? `  ${d.engine}` : ''}`),
    ),
    ...section(
      `Data${r.volumesKnown ? ` (${r.totalLabel})` : ''}`,
      r.volumesKnown
        ? r.volumes.map(
            (v) => `${v.name} of ${v.applicationName}  ${v.sizeLabel}`,
          )
        : ['could not be read: there may be some'],
    ),
    ...(r.dataWarning ? ['', chalk.yellow(`   ${r.dataWarning}`)] : []),
    ...r.notes.map((note) => `   ${note}`),
    '   The stack it came from does not change.',
  ];
}

/** What `--last-backup` keeps, or that it could. An older Flui does not say. */
export function lastBackupPlanLines(
  { lastBackup }: Pick<InstanceRemoval, 'lastBackup'>,
  asked: boolean | undefined,
): string[] {
  if (!lastBackup || asked === false) return [];
  const { possible, reason, databases, notKept, keptUntil } = lastBackup;
  if (!asked) {
    return possible ? ['   To back up its databases first: --last-backup'] : [];
  }
  if (!possible) {
    return ['', chalk.yellow(`   No last backup can be made. ${reason}`)];
  }
  return [
    ...section(
      'Backed up first',
      databases.map((d) => `${chalk.bold(d.name)}  in ${d.destination}`),
    ),
    ...section('Not kept', notKept),
    '',
    `   Nothing is removed until that is stored. The backup is deleted by itself ${moment(new Date(keptUntil).toISOString())}.`,
    ...(reason ? [`   ${reason}`] : []),
  ];
}

const LAST_BACKUP_STATES: Record<string, string> = {
  going: 'being made: nothing is removed until it is stored',
  blocked: 'cannot be made, so nothing is removed',
  waking: 'waits for the instance to wake up',
  asleep: 'cannot be made while the instance is asleep, so nothing is removed',
};

export function lastBackupLines({
  lastBackup,
}: Pick<Instance, 'lastBackup'>): string[] {
  if (!lastBackup) return [];
  const { state, reason, databases } = lastBackup;
  return section('Last backup', [
    LAST_BACKUP_STATES[state] ?? state,
    ...databases.map(
      (d) =>
        `${chalk.bold(d.name)}  ${d.stored ? 'stored' : 'not stored yet'}  in ${d.destination}`,
    ),
    ...(reason ? [chalk.yellow(reason)] : []),
  ]);
}

const CLONE_STATES: Record<string, string> = {
  making: 'being made',
  failed: 'stopped',
  needs_check: 'stopped: its data needs a check',
  leaving: 'being removed',
};

export function cloneLines(c: Clone): string[] {
  const state = c.state ? (CLONE_STATES[c.state] ?? c.state) : 'done';
  return [
    '',
    `   ${chalk.bold(c.name)}  ${c.state === 'failed' || c.state === 'needs_check' ? chalk.red(state) : state}${c.copyOf ? chalk.dim(`  a copy of ${c.copyOf}`) : ''}`,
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

export const cloneProgress = (c: Clone): string =>
  c.state === 'leaving'
    ? `Removing ${c.name}`
    : `Making ${c.name}: ${c.progress}%${waiting(c.waitingFor)}`;

export const instanceProgress = (i: InstanceDetail): string => {
  if (i.state === 'removing') return `Removing ${i.name}`;
  if (i.waitingForRoom) {
    return `${i.name} waits for a server with room for it`;
  }
  return `${i.asleep ? 'Waking' : 'Preparing'} ${i.name}: ${i.attempt?.progress ?? 0}%${waiting(i.attempt?.waitingFor)}`;
};

const waiting = (list: string[] | undefined): string =>
  list?.length ? `, waiting for ${list.join(', ')}` : '';
