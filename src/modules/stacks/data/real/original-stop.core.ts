import type { PausedWorkload } from '../../../applications/services/volume-pause-lease.service';
import { type CopyNote, noteOf } from '../../core/copy-notes.core';

export const NOT_KEPT = 'It runs again, and what was copied is not kept.';
/** Past this the original starts again, and what was copied is thrown away. */
export const MOST_STOPPED_MINUTES = 15;
export const TOO_LONG = `The original was stopped for ${MOST_STOPPED_MINUTES} minutes, which is as long as Flui keeps it stopped, and the copy was not over. ${NOT_KEPT}`;
/** An estimate is not a promise, so it leaves room for being wrong. */
export const MOST_FORESEEN_MINUTES = 10;
/** Of a request that waited longer, whoever made it no longer expects anything to stop. */
export const ASKED_FOR_MS = 6 * 3_600_000;
/** What a program is given to end what it is doing, when nothing else is said of it. */
export const USUAL_CLOSING_SECONDS = 30;
/** To be seen as stopped, and to start again. */
const AROUND_SECONDS = 90;
const TO_BEGIN_SECONDS = 30;
const BYTES_PER_SECOND = 10 * 1024 ** 2;

/** What a person was told of the stop, and said yes to. */
export interface StopAsked {
  minutes: number;
}

/** What was stopped, and of which application. */
export interface StoppedWorkload extends PausedWorkload {
  app: string;
}

/** How far the stop of the original is. Written before anything of it is touched. */
export interface OriginalStop {
  /** Nothing is touched yet while it is `asked`. It is `over` once all of it was copied, or nobody wants it any more. */
  state: 'asked' | 'stopping' | 'stopped' | 'over';
  at: string;
  until: string;
  /** Every part of the original, where nothing else may begin meanwhile. */
  apps: string[];
  /** What its slowest program may take to close, when it is more than usual. */
  closingSeconds?: number;
  workloads: StoppedWorkload[];
  /** When all of it was given back. */
  endedAt?: string;
  /** Why the copy is lost, for whoever goes on with it once the original is back. */
  lost?: string;
}

export interface ForeseenStop {
  possible: boolean;
  /** About how long. */
  minutes: number;
  mostMinutes: number;
  /** What would be stopped. */
  applications: string[];
  /** Why it cannot be asked for. */
  reason: string | null;
  /** What whoever asks for it has to know before they do. */
  noted: CopyNote[];
}

/** What keeps the original from being stopped now. */
export interface InTheWay {
  why: string;
  /** It is over by itself: what a copy that is ready for the stop waits for. */
  awaited?: string;
}

export interface StopCheck {
  inTheWay: InTheWay | null;
  /** What its slowest program may take to close. */
  closingSeconds: number;
  noted: CopyNote[];
}

/** Whether any of it may be stopped, or about to be. */
export const isStopOpen = (stop: OriginalStop | undefined): boolean =>
  !!stop && !stop.endedAt;

/** Whether something of the original is stopped for this copy, as far as is known. */
export const holdsOriginal = (stop: OriginalStop | undefined): boolean =>
  isStopOpen(stop) && stop.state !== 'asked';

/** All of it was copied while the original was stopped, and that runs again. */
export const isWhole = (stop: OriginalStop | undefined): boolean =>
  stop?.state === 'over' && !!stop.endedAt;

/** Its programs are asked to stop, and end what they are doing. */
export const stoppingMs = ({
  closingSeconds = USUAL_CLOSING_SECONDS,
}: Pick<OriginalStop, 'closingSeconds'>): number =>
  (closingSeconds + 150) * 1000;

const NOTHING_FOUND: StopCheck = {
  inTheWay: null,
  closingSeconds: USUAL_CLOSING_SECONDS,
  noted: [],
};

/** `again`: the seconds it takes to read what changed in files that were read already. */
export function stopFor(
  applications: string[],
  copied: ReadonlyArray<{ bytes: number; again?: number }>,
  fromBackup: string[] = [],
  check: StopCheck = NOTHING_FOUND,
): ForeseenStop {
  const { inTheWay, closingSeconds, noted } = check;
  const seconds = copied.reduce(
    (sum, { bytes, again }) =>
      sum + (again ?? TO_BEGIN_SECONDS + bytes / BYTES_PER_SECOND),
    AROUND_SECONDS + closingSeconds,
  );
  const minutes = Math.ceil(seconds / 60);
  const why = () => {
    if (fromBackup.length) {
      return `The data of ${listed(fromBackup)} comes from a backup, so it would not be of the same moment as the rest. Copy it as it is now.`;
    }
    if (!copied.some((c) => c.again !== undefined)) {
      return 'No files are copied, and each database is copied as it is at one moment while the original goes on.';
    }
    if (minutes > MOST_FORESEEN_MINUTES) {
      const closing =
        closingSeconds > USUAL_CLOSING_SECONDS
          ? `, of which its programs may take ${Math.ceil(closingSeconds / 60)} to close`
          : '';
      return `It would be stopped for about ${minutes} minutes${closing}, which is too near the ${MOST_STOPPED_MINUTES} Flui stops an original for.`;
    }
    return inTheWay?.why ?? null;
  };
  const reason = why();
  return {
    possible: !reason,
    minutes,
    mostMinutes: MOST_STOPPED_MINUTES,
    applications,
    reason,
    noted: reason ? [] : [...notesOf(applications, minutes), ...noted],
  };
}

const listed = (names: string[]) => names.map((n) => `"${n}"`).join(', ');

const notesOf = (applications: string[], minutes: number): CopyNote[] => [
  noteOf(
    'original_stopped',
    `The files and the databases of the copy are then of one moment, because the original is stopped while the last of them is copied: ${listed(applications)} and their scheduled jobs, for about ${minutes} minutes. Whoever uses them finds them not answering. It begins only once everything else is ready.`,
  ),
  noteOf(
    'starts_again',
    `They start again, as they were, as soon as that is over. When it is not after ${MOST_STOPPED_MINUTES} minutes, they start again all the same, and the copy is thrown away.`,
  ),
  LONGER,
  noteOf(
    'jobs_skipped',
    'A scheduled job that would run while they are stopped is skipped, and does not run later by itself.',
  ),
  noteOf(
    'place_not_kept',
    'While they are stopped, their place on the servers is free, and no application of this copy starts in it. When anything else does, they start again once there is room.',
  ),
  noteOf(
    'written_from_outside',
    'Nothing is written in the original. Whatever else writes in its databases, outside of this stack, is not stopped, and what it writes meanwhile may be in one part of the copy and not in another.',
  ),
];

/** What can keep the original stopped past the time that was said. */
const LONGER = noteOf(
  'may_last_longer',
  `Two things can make it longer than ${MOST_STOPPED_MINUTES} minutes. If Flui itself stops meanwhile, the original stays down until Flui is back. And an application that keeps files starts again only once its last program has closed, because two at once could damage them: if that one does not close, or its server stops answering, it may take up to an hour.`,
);
