import type {
  InitStep,
  InitOccasion,
} from '../../applications/utils/application-init.util';
import { isOnlyForFlui } from '../core/real-data-held.core';
import type {
  DataRun,
  SavedData,
  InstanceData,
  DataWanted,
} from './instance-data.types';
import { inMinutes } from './volume-copies.core';

export type {
  DataRun,
  StepPlan,
  RepositoryAt,
  SavedData,
  FreshBackup,
  InstanceData,
  DataWanted,
} from './instance-data.types';
export {
  holdsData,
  dataOf,
  usesData,
  sharedBy,
  portsAskedOf,
  occasionIn,
  whyNoCommand,
  workedOnBy,
  databaseCalled,
  reaches,
} from './used-data.core';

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

/** Flui's own, and nothing a person has to read. */
const isAside = ({ kind }: DataRun): boolean =>
  kind === 'look' || kind === 'settings';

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
      r.state === 'failed' && !r.optional && r.kind !== 'save' && !isAside(r),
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
      .filter((r) => !isAside(r))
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
