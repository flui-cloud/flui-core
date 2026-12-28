import type {
  InitStep,
  InitOccasion,
} from '../../applications/utils/application-init.util';
import type { ApplicationScaling } from '../../applications/interfaces/source-config.interface';
import { holesIn } from '../core/copy-remap.core';
import { needsOf } from '../core/copy-settle.core';
import { isOnlyForFlui } from '../core/real-data-held.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../core/stack-snapshot.core';
import type { StackInstanceVersion } from '../entities/stack-instance.entity';
import type {
  LastBackupAsked,
  LastBackupWork,
  LeavesAwake,
} from '../last-backup/last-backup.core';
import type { DefinitionsAsk } from './definitions/definitions.core';
import type { RealDataState } from './real/real-data.core';
import type { ChosenBackup } from './restored/restored-data.service';
import {
  SavedVolume,
  SavingData,
  VolumeFacts,
  inMinutes,
} from './volume-copies.core';

/** One job on the data of an instance, written before the job exists. */
export interface DataRun {
  /** Names the job, so the same run is never two jobs. */
  id: string;
  /** `look` reads how much is on a volume, `restore` puts back what a `save` kept; `copy` brings in the data of the original; `definitions`, which is no job, how a broker is set up. */
  kind:
    | 'step'
    | 'verify'
    | 'look'
    | 'save'
    | 'restore'
    | 'copy'
    | 'definitions';
  /** The backup it loads, for a `copy` that is not of the original as it is now. */
  backup?: ChosenBackup;
  /** The space its job is in, when it is not the instance's own. */
  place?: string;
  /** A second job takes in what it sends, in the space of the instance. */
  receives?: true;
  /** It read everything once, and waits for the original to stop before it reads what changed. */
  waits?: true;
  /** The application of the instance the step belongs to, or the volume that is saved. */
  component: string;
  label: string;
  /** The name of the step, or that of the volume. */
  step: string;
  on: InitOccasion | null;
  digest: string | null;
  /** What was wanted of the instance when it began. */
  generation: number;
  state: 'starting' | 'running' | 'done' | 'failed';
  /** For a failure that is noted and stops nothing. */
  optional?: boolean;
  repeatable?: boolean;
  /** The version before kept running during it. */
  kept?: boolean;
  /** It ended before its program started, so it changed nothing. */
  untouched?: boolean;
  /** The data it ran on was that of the original, not prepared and checked yet. */
  raw?: true;
  /** What it was for is over: it is history. */
  closed?: boolean;
  startedAt: string;
  /** How often what it needs did not answer. */
  tries?: number;
  endedAt?: string;
  reason?: string;
  /** What it said of the whole volume it worked on. */
  volume?: VolumeFacts;
  /** The end of its output, without the secrets of the instance. */
  log?: string;
}

export interface StepPlan {
  digest: string;
  steps: InitStep[];
  /** Where the files of its steps are read. */
  source?: RepositoryAt;
  /** Why it has none, when there might have been some. */
  note?: string;
}

export interface RepositoryAt {
  owner: string;
  repo: string;
  commit: string;
}

/** Everything on the volumes of an instance, as it was at one moment with nothing of it running. */
export interface SavedData {
  at: string;
  volumes: SavedVolume[];
  /** About how long everything is stopped while it is put back. */
  minutes?: number;
  /** What ran on it, and the version each component's steps had been done for. */
  versions: StackInstanceVersion[];
  applied: Record<string, string>;
  /** How its brokers had been set up, which is on their volumes. */
  definitions: DataRun[];
  /** It holds data of the original. */
  real?: RealDataState;
}

/** Written before it is asked for, so that it is never taken twice. */
export interface FreshBackup {
  /** Written on the backup too, to find it again. */
  id: string;
  since: string;
  jobId?: string;
  /** It was not waited for any longer, and may still end by itself. */
  givenUp?: true;
  /** It is waited for a second time. */
  again?: true;
  /** Once it is in its storage. */
  chosen?: ChosenBackup;
}

/** What Flui did to the data of an instance. Only whoever holds the instance writes it. */
export interface InstanceData {
  started: 'empty' | 'restored';
  /** For each application, the image its data was last prepared for. */
  applied: Record<string, string>;
  plans: Record<string, StepPlan>;
  runs: DataRun[];
  /** The applications stopped for a step, with the release they ran: they start again after it. */
  paused: Record<string, string>;
  /** Those whose scheduled jobs do not start, until everything runs on its data again. */
  suspended?: string[];
  /** Since when each thing that has to go is still there, for the request it has to go for, and when it was last looked at. */
  waiting?: {
    generation: number;
    since: Record<string, string>;
    lookedAt: string;
  };
  /** How many copies each had, while it runs one. */
  copies: Record<string, { replicas: number; scaling?: ApplicationScaling }>;
  saved?: SavedData;
  saving?: SavingData;
  /** When its volumes were last looked at for a save: about how long that stops everything, and the applications with files that have more than a copy keeps. */
  measured?: { minutes: number; losing: string[] };
  /** The volumes still waiting for what was saved, by name: nothing runs before they have it. */
  restoring?: string[];
  /** The request the old data began to go for, by generation. It stays until the new is all there, whatever is asked meanwhile. */
  begun?: number;
  /** What did not move since all of it was stopped, for one request, and how often that began anew. */
  still?: { generation: number; of: Record<string, string>; rounds: number };
  /** The request for data of the original, by generation, that ended before any came to an instance that never had some. */
  neverCame?: number;
  /** The data of the original, once somebody asked for it. */
  real?: RealDataState;
  /** The new backups its data is to come from, for one request, by the name of the component. */
  fresh?: { generation: number; of: Record<string, FreshBackup> };
  /** What its databases wrote down before this may quote data as it is in the original: nobody is shown it. */
  linesFrom?: string;
  /** The last requests of each kind that were carried out, by generation. */
  savedFor?: number;
  renewed?: number;
  /** The backup made of its databases before it is removed, when one was wanted. */
  lastBackup?: LastBackupWork;
  /** It has not run whole yet, so nobody used what is in it. Left out when that is not certain. */
  neverReady?: true;
}

/** What people asked about the data. Written with the request, never by a worker. */
export interface DataWanted {
  /** Whether a last backup is made before it is removed, asked with its removal. */
  lastBackup?: LastBackupAsked;
  leaves?: LeavesAwake;
  /** When Flui first found something being done to it at its end. One before its end now is of an earlier one. */
  heldUpSince?: string;
  /** The generation somebody vouched for the data at. */
  checked?: number;
  save?: { generation: number; versions: StackInstanceVersion[] };
  /** Its brokers are set up as those of the original, for whoever asked. */
  definitions?: DefinitionsAsk;
  again?: {
    generation: number;
    from: 'empty' | 'saved' | 'real';
    /** What was wanted of its versions until then, for when this comes to nothing. */
    versionsBefore?: StackInstanceVersion[];
  };
}

export const newData = (started: InstanceData['started']): InstanceData => ({
  started,
  applied: {},
  plans: {},
  runs: [],
  paused: {},
  copies: {},
});

const RUNS_KEPT = 60;

/** The oldest that are over go first; one that is not over never does. */
export function withRun(runs: DataRun[], run: DataRun): DataRun[] {
  const extra = runs.length + 1 - RUNS_KEPT;
  const gone = new Set(
    runs.filter((r) => r.closed).slice(0, Math.max(extra, 0)),
  );
  return [...runs.filter((r) => !gone.has(r)), run];
}

/** The last one of its kind for this component, unless it is history. */
export const lastOf = (
  { runs }: Pick<InstanceData, 'runs'>,
  at: Pick<DataRun, 'kind' | 'component'>,
  step?: string,
): DataRun | undefined =>
  runs
    .filter(
      (r) =>
        !r.closed &&
        r.kind === at.kind &&
        r.component === at.component &&
        (!step || r.step === step),
    )
    .at(-1);

export const isGoing = ({ state, closed }: DataRun): boolean =>
  !closed && (state === 'starting' || state === 'running');

/** It is history from here on. One that was still going was given up, and never goes on. */
export function closeRun(run: DataRun): void {
  if (isGoing(run)) {
    Object.assign(run, {
      state: 'failed',
      reason: 'It was given up before it was over.',
      endedAt: new Date().toISOString(),
    });
  }
  run.closed = true;
}

const isStep = ({ kind }: DataRun): boolean =>
  kind === 'step' || kind === 'verify';

export type StepNext =
  | { do: 'done' }
  | { do: 'start'; kind: 'step' | 'verify' }
  | { do: 'resume'; run: DataRun };

/**
 * What one step still needs, from what is recorded. A failure that may not be
 * tried again never gets here: `doubtIn` is asked first.
 */
export function nextOf(
  { runs }: Pick<InstanceData, 'runs'>,
  at: {
    component: string;
    step: InitStep;
    on: InitOccasion;
    digest: string;
  },
): StepNext {
  const { step, on } = at;
  const last = runs
    .filter(
      (r) =>
        !r.closed &&
        isStep(r) &&
        r.component === at.component &&
        r.step === step.name &&
        r.on === on,
    )
    .at(-1);
  const start: StepNext = { do: 'start', kind: 'step' };
  if (!last) return start;
  const over =
    last.state === 'done' && (!step.verify || last.kind === 'verify');
  if (last.digest !== at.digest) {
    // Sample data is there already, whatever version comes after it.
    return over && on !== 'update' && !step.on.includes('update')
      ? { do: 'done' }
      : start;
  }
  if (last.state === 'starting') return { do: 'resume', run: last };
  if (over || (last.state === 'failed' && last.optional)) {
    return { do: 'done' };
  }
  return last.state === 'done' ? { do: 'start', kind: 'verify' } : start;
}

/** The runs whose failure is the last thing known of what they were for. */
function failures(runs: DataRun[]): DataRun[] {
  const last = new Map<string, DataRun>();
  for (const run of runs) {
    if (run.closed) continue;
    const kind = isStep(run) ? 'step' : run.kind;
    last.set(JSON.stringify([kind, run.component, run.step, run.on]), run);
  }
  return [...last.values()].filter(
    (r) =>
      r.state === 'failed' &&
      !r.optional &&
      r.kind !== 'save' &&
      r.kind !== 'look',
  );
}

/**
 * What nothing may go on after: a failure nobody vouched for since, unless its
 * step was declared repeatable and is about to be run and checked again. One
 * that never started stops only the attempt it was part of.
 */
export function doubtIn(
  { runs }: Pick<InstanceData, 'runs'>,
  now: {
    generation: number;
    checked?: number;
    runsAgain: (run: DataRun) => boolean;
  },
): DataRun | null {
  return (
    failures(runs).find((run) => {
      const asked = now.generation > run.generation;
      if (run.untouched) return !asked;
      if ((now.checked ?? 0) > run.generation) return false;
      return !(asked && run.repeatable && now.runsAgain(run));
    }) ?? null
  );
}

/** True when all that stopped the instance is a step that may be run again without anybody looking. */
export function mayRepeat(
  data: InstanceData | null,
  wanted: DataWanted | null,
): boolean {
  const open = failures(data?.runs ?? []).filter(
    (r) => !r.untouched && r.generation >= (wanted?.checked ?? 0),
  );
  return open.length > 0 && open.every((r) => r.repeatable);
}

/** Whether its data can be thrown away without asking: it was never ready, and nobody looked after it since. */
export const isUnused = (
  data: InstanceData | null,
  wanted: DataWanted | null,
): boolean => !!data?.neverReady && !wanted?.checked && !data.saved;

/** It was whole once, and what is in it now is not on its way out. */
export const isWorthKeeping = (data: InstanceData): boolean =>
  !data.neverReady && !isOnlyForFlui(data) && data.real?.state !== 'cleared';

/** Its old data began to go, and the new is not all there: other work on it would find neither. */
export const isHalfGone = (data: InstanceData | null): boolean =>
  (!!data?.begun || !!data?.restoring?.length) && isWorthKeeping(data);

/** What can be put back. An earlier Flui kept databases only, and nothing of that is read. */
export const savedIn = (
  data: Pick<InstanceData, 'saved'> | null | undefined,
): SavedData | undefined =>
  data?.saved?.volumes?.length && data.saved.volumes.every((v) => v.sum)
    ? data.saved
    : undefined;

export const savingWords = ({ measured }: InstanceData): string =>
  `the data to be saved, with everything stopped for about ${inMinutes(measured?.minutes ?? 1)}`;

export const NOT_WHOLE_SAVED =
  'What was saved of it was saved by an earlier version of Flui, which did not keep all of it, so it cannot be put back. Its data is as it was.';

/** Flui works on data this application uses, or stopped before that was over: nothing of it may start. */
export const isAtWork = (data: InstanceData, app: string): boolean =>
  !!data.suspended?.includes(app) ||
  !!data.paused?.[app] ||
  !!data.begun ||
  !!data.restoring?.length ||
  (!!data.saving?.generation && !data.saving.failed) ||
  data.runs.some(isGoing);

export const holdsData = (c: SnapshotComponent): boolean =>
  !!(c.configuration as { volumes?: unknown[] }).volumes?.length;

/** Those of this copy with data the component reads or writes, itself included. */
export function dataOf(
  component: SnapshotComponent,
  { components }: Pick<StackSnapshot, 'components'>,
): SnapshotComponent[] {
  const needs = new Set(needsOf({ source: component }));
  return components.filter(
    (c) => holdsData(c) && (c === component || needs.has(c.applicationId)),
  );
}

/** Its own volume, one of something it reads, or a dependency the stack shares, which is real. */
export const usesData = (
  component: SnapshotComponent,
  snapshot: Pick<StackSnapshot, 'components'>,
): boolean =>
  dataOf(component, snapshot).length > 0 || sharedBy(component).length > 0;

export const sharedBy = (component: SnapshotComponent): string[] => [
  ...new Set(
    holesIn(component).flatMap((h) =>
      h.put === 'shared' ? [h.dependency] : [],
    ),
  ),
];

/** The ports the component asks of a dependency the stack shares. */
export const portsAskedOf = (
  dependency: string,
  component: SnapshotComponent,
): number[] =>
  holesIn(component).flatMap((h) =>
    h.put === 'shared' && h.dependency === dependency && h.port
      ? [Number(h.port)]
      : [],
  );

/**
 * What a step of a new copy is for, when some of its data is copied and some
 * starts empty: the database it names, and without one all that its component
 * reads.
 */
export function occasionIn(
  step: InitStep,
  component: SnapshotComponent,
  snapshot: Pick<StackSnapshot, 'components'>,
  isCopied: (c: SnapshotComponent) => boolean,
): 'empty' | 'restored' {
  const worksOn = workedOnBy(step, component, snapshot);
  return worksOn.length && !worksOn.some(isCopied) ? 'empty' : 'restored';
}

/** The data of the stack a step is taken to work on. */
export function workedOnBy(
  { sql, load, verify }: InitStep,
  component: SnapshotComponent,
  snapshot: Pick<StackSnapshot, 'components'>,
): SnapshotComponent[] {
  const service = (sql ?? load ?? verify)?.service;
  const called = service && databaseCalled(service, component, snapshot);
  if (called && holdsData(called)) return [called];
  return sql || load ? [] : dataOf(component, snapshot);
}

/** The database a step names: a service of its component, or another part of the stack. */
export function databaseCalled(
  service: string,
  component: SnapshotComponent,
  { components }: Pick<StackSnapshot, 'components'>,
): SnapshotComponent | undefined {
  return (
    components.find(
      (c) =>
        c.attachedTo?.applicationId === component.applicationId &&
        c.attachedTo.service === service,
    ) ?? components.find((c) => c.label === service || c.name === service)
  );
}

/** Whether `from` waits, directly or not, for `to`. */
export function reaches(
  from: SnapshotComponent,
  to: SnapshotComponent,
  { components }: Pick<StackSnapshot, 'components'>,
): boolean {
  const seen = new Set<string>();
  const visit = (component: SnapshotComponent): boolean =>
    needsOf({ source: component }).some((id) => {
      if (id === to.applicationId) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      const next = components.find((c) => c.applicationId === id);
      return !!next && visit(next);
    });
  return visit(from);
}

/** What a person reads of an instance's data: never the output of a check, nor where a secret is. */
export interface InstanceDataView {
  steps: Array<{
    component: string;
    name: string;
    what: DataRun['kind'];
    on: InitOccasion | null;
    state: DataRun['state'];
    /** A failure that stopped nothing. */
    optional: boolean;
    startedAt: string;
    endedAt: string | null;
    reason: string | null;
    log: string | null;
  }>;
  savedAt: string | null;
  /** About how many minutes a save stops everything, as last measured. */
  saveMinutes: number | null;
  /** The same for putting back what is saved. */
  restoreMinutes: number | null;
  /** What saving does not keep and putting back does not change, each in a sentence. */
  notKept: string[];
  notes: string[];
}

/**
 * What a step printed while it prepared data of the original can have a row of
 * it, in an error above all. Nobody reads it before the data is ready, nor
 * that of one that failed all the same; a limited key never does.
 */
function printed(
  { real }: InstanceData,
  run: DataRun,
  limited: boolean,
): string | null {
  const isOpen =
    !real ||
    !isStep(run) ||
    !(run.raw || run.on === 'restored') ||
    (real.state === 'ready' && run.state !== 'failed' && !limited);
  if (isOpen) return run.log ?? null;
  if (isGoing(run) || run.untouched) return null;
  const what = `the ${run.kind === 'verify' ? 'check of the ' : ''}step "${run.step}"`;
  return [
    run.state === 'failed' && `T${what.slice(1)} failed.`,
    `What ${run.state === 'failed' ? 'it' : what} printed is not shown, because it ran on data of the original and may have printed some of it.`,
    real.state === 'cleared' && 'It was removed with that data.',
    ['copying', 'preparing'].includes(real.state) &&
      run.state === 'done' &&
      'It can be read once the data is ready.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** `readable` says of which applications the output may be read, `limited` that a key kept to instances asks. */
export function dataView(
  data: InstanceData | null,
  readable: ReadonlySet<string>,
  limited = false,
  notKept: string[] = [],
): InstanceDataView {
  return {
    steps: (data?.runs ?? [])
      .filter((r) => r.kind !== 'look')
      .map((r) => ({
        component: r.label,
        name: r.step,
        what: r.kind,
        on: r.on,
        state: r.state,
        optional: !!r.optional,
        startedAt: r.startedAt,
        endedAt: r.endedAt ?? null,
        reason: r.reason ?? null,
        log: readable.has(r.component) ? printed(data, r, limited) : null,
      })),
    savedAt: savedIn(data)?.at ?? null,
    saveMinutes: data?.measured?.minutes ?? null,
    restoreMinutes: savedIn(data)?.minutes ?? null,
    notKept,
    notes: Object.values(data?.plans ?? {}).flatMap((p) => p.note ?? []),
  };
}
