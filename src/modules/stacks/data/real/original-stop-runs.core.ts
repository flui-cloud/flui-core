import { CronExpressionParser } from 'cron-parser';
import { formatUtcMoment } from '../../../backups/utils/backup-cron.util';
import { MOST_STOPPED_MINUTES } from './original-stop.core';
import { type CopyNote, noteOf } from '../../core/copy-notes.core';

/** A schedule of the original, which is stopped with the rest. */
export interface Schedule {
  name: string;
  /** The part of the original it is of. */
  app: string;
  cron: string;
  timeZone?: string | null;
}

export interface RunsMeanwhile {
  /** The first one no other makes up for within the hour. */
  lost: { schedule: Schedule; at: Date } | null;
  /** From when there is none of those. Null when no such time was found. */
  from: Date | null;
  /** They lose a run, and have another one within the hour. */
  often: Schedule[];
  /** Nobody can tell when they run. */
  unknown: Schedule[];
}

const MINUTE = 60_000;
const AN_HOUR = 60 * MINUTE;
/** Of whatever leaves no quarter of an hour free this often, none is looked for any further. */
const MOST_LOOKED = 100;

/** Written in ways the cluster runs and the reader of schedules does not know. */
const asRead = (cron: string) =>
  cron.trim() === '@midnight' ? '@daily' : cron;

const nextOf = ({ cron, timeZone }: Schedule, after: number): number =>
  CronExpressionParser.parse(asRead(cron), {
    currentDate: new Date(after),
    tz: timeZone || 'UTC',
  })
    .next()
    .getTime();

/** The last run that falls while it is stopped from then on, and whether another one makes up for it soon. */
function skippedFrom(
  schedule: Schedule,
  from: number,
): { at: number; isLost: boolean } | null {
  let at: number | null = null;
  let next = nextOf(schedule, from);
  while (next <= from + MOST_STOPPED_MINUTES * MINUTE) {
    at = next;
    next = nextOf(schedule, at);
  }
  return at && { at, isLost: next - at > AN_HOUR };
}

/** Which runs fall while the original is stopped, when that begins now. */
export function runsMeanwhile(
  schedules: Schedule[],
  now = Date.now(),
): RunsMeanwhile {
  const often: Schedule[] = [];
  const unknown: Schedule[] = [];
  const known: Schedule[] = [];
  for (const schedule of schedules) {
    try {
      const skipped = skippedFrom(schedule, now);
      known.push(schedule);
      if (skipped && !skipped.isLost) often.push(schedule);
    } catch {
      unknown.push(schedule);
    }
  }
  const lostFrom = (from: number) =>
    known
      .map((schedule) => ({ schedule, ...skippedFrom(schedule, from) }))
      .filter((one) => one.isLost)
      .sort((a, b) => a.at - b.at)[0];
  const first = lostFrom(now);
  let from = now;
  let lost = first;
  for (let i = 0; lost && i < MOST_LOOKED; i++) {
    from = lost.at + MINUTE;
    lost = lostFrom(from);
  }
  return {
    lost: first ? { schedule: first.schedule, at: new Date(first.at) } : null,
    from: lost ? null : new Date(from),
    often,
    unknown,
  };
}

const called = ({ name, app }: Schedule) => `"${name}" of "${app}"`;

export const whyLost = ({ lost, from }: RunsMeanwhile): string =>
  `The scheduled job ${called(lost.schedule)} runs at ${formatUtcMoment(lost.at)}, and what falls while the original is stopped is skipped. ${from ? `Ask for it from ${formatUtcMoment(from)} on.` : 'Turn it off first, or copy it as it is now.'}`;

export const whyUnknown = ({ unknown }: RunsMeanwhile): string =>
  `Flui cannot tell when ${unknown.map((s) => `${called(s)} ("${s.cron}")`).join(', ')} runs, so a run of it could be skipped while the original is stopped, and nobody would know. Turn it off first, or copy it as it is now.`;

export const saidOfRuns = ({ often }: RunsMeanwhile): CopyNote[] => [
  ...(often.length
    ? [
        noteOf(
          'jobs_skipped',
          `A run of ${often.map(called).join(', ')} that falls while the original is stopped is skipped: the next one comes within the hour.`,
        ),
      ]
    : []),
];
