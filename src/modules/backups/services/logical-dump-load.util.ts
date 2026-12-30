import { counted } from '../../stacks/data/real/engines/engine-copy';
import {
  LoadedBeforeError,
  UnusableBackupError,
} from './continuous-backup-engine.interface';

/** Lines that quote what is in the data, or the command that carried it. */
const QUOTES_DATA =
  /^\s*(CONTEXT|DETAIL|STATEMENT|HINT|Command was)\b|\bCONTEXT: |--------------|^(INSERT|COPY) /;

/** The end of what a job said, without a word of what was in the database. */
export const tellableLog = (logs: string): string =>
  logs
    .trim()
    .split('\n')
    .filter((line) => !QUOTES_DATA.test(line))
    .slice(-6)
    .map((line) => line.slice(0, 300))
    .join(' | ');

/** The whole line: what a row holds is quoted in others. */
const NO_ROLE =
  /^pg_restore: error: could not execute query: ERROR: {2}role "(.+)" does not exist$/m;

/** Somebody the dump names, who is not in the server it was loaded into. */
export const missingRole = (logs: string): string | null =>
  NO_ROLE.exec(logs)?.[1] ?? null;

const DAMAGED =
  'This backup is damaged or incomplete, so it cannot be restored. Choose another one';
const GONE =
  'This backup is no longer in its storage, so it cannot be restored. Choose another one';
const NO_ROOM =
  'The new database has no room for this backup. Free space on the server, or restore it where there is more';
const UNREAD =
  'The backup storage stopped answering before all of the backup was read, so it was not restored. The backup was not changed: check its storage, then restore it again';

/** What the storage, or its encryption, answered to whoever read the backup: a cause of its own, or null. */
export function whyUnread(fetched: string): 'damaged' | 'gone' | null {
  if (/failed to authenticate|bad password/i.test(fetched)) return 'damaged';
  return /(object|directory) not found|NoSuchKey|NoSuchBucket/i.test(fetched)
    ? 'gone'
    : null;
}

interface PodSeen {
  status?: {
    containerStatuses?: Array<{
      name: string;
      state?: {
        terminated?: { exitCode?: number; reason?: string };
      };
    }>;
  };
}

/** From here on it was killed, or never ran: a script of Flui ends with less, and says so to the other. */
const NOT_ITS_OWN_END = 126;
const NEVER_RAN = /StartError|ContainerCannotRun/;

/**
 * Why a load that still goes on will never end: one of the two that share it
 * was killed, and could not tell the other, which waits for it.
 */
export function whyHalfStopped(
  pod: PodSeen | undefined,
  { isFerretDb = false } = {},
): string | null {
  const why = whichStopped(pod);
  return why && isFerretDb
    ? `${why}. What is written in this database before the next restore may be removed`
    : why;
}

function whichStopped(pod: PodSeen | undefined): string | null {
  const all = pod?.status?.containerStatuses ?? [];
  if (all.every((c) => c.state?.terminated)) return null;
  const killed = all.find(
    ({ state }) => state?.terminated?.exitCode >= NOT_ITS_OWN_END,
  );
  if (!killed) return null;
  if (NEVER_RAN.test(killed.state.terminated.reason)) {
    return 'The image of one of the two that load the backup could not run it, so it was not restored. The backup was not changed';
  }
  const isOutOfMemory = killed.state.terminated.reason === 'OOMKilled';
  if (killed.name === 'fetch') {
    return isOutOfMemory
      ? 'Reading the backup took all the memory it may have, so it was not restored. The backup was not changed'
      : 'What reads the backup was stopped before its end, so it was not restored. The backup was not changed: restore it again';
  }
  return isOutOfMemory
    ? 'Loading the backup took all the memory it may have, so it was stopped before its end. The backup was not changed'
    : 'What loads the backup was stopped before its end. The backup was not changed: restore it again';
}

/** The collections that are in the way, as a load of FerretDB says them. */
function inTheWay(count: string | undefined, first: string): string {
  if (!count) return 'collections';
  const names = Buffer.from(first, 'base64').toString();
  const more = Number(count) - 3;
  return `${counted(Number(count), 'collection')} (${names.replace(/\s+/g, ' ')}${more > 0 ? ` and ${more} more` : ''})`;
}

/**
 * What somebody wrote in what a load had put there, which went when the server
 * was emptied. At least: those they deleted meanwhile are not seen.
 */
export function whatWasDropped(logs: string): string | null {
  const lines = new Set(logs.split('\n'));
  const said = [...logs.matchAll(/^FLUI_LOAD_DROPPING=(\d+) (\w+)$/gm)].map(
    ([, n, by]) => {
      const gone = `at least ${counted(Number(n), 'document')} written in the database`;
      // Of a removal that was stopped halfway, nobody knows how many went.
      const went = Number(n) === 1 ? 'was' : 'were';
      const were = lines.has(`FLUI_LOAD_DROPPED=${n} ${by}`)
        ? went
        : 'may have been';
      return by === 'earlier'
        ? `An earlier load had stopped halfway, and ${gone} after it ${were} removed with what it had put there.`
        : `While the backup was being loaded, ${gone} by somebody else ${were} removed with it.`;
    },
  );
  return said.length ? said.join(' ') : null;
}

/** A load of FerretDB, which says itself why it went no further. */
function whyStopped(logs: string): string | null {
  const [, why, from, into] =
    /^FLUI_LOAD_STOPPED=(\w+)(?: (\S+) (\S*))?$/m.exec(logs) ?? [];
  switch (why) {
    case 'unnamed':
      return 'This backup of FerretDB does not hold the names of its collections, so it cannot be restored. Take a new one, which can be';
    case 'version':
      return `This backup was taken with version ${from} of the DocumentDB extension and the new database has ${into ? `${into}, which is older` : 'none'}. Flui restores it only into the same version or a later one`;
    case 'held':
      return `The new database already holds ${inTheWay(from, into)}, and a backup of FerretDB is restored only into an empty one. Nothing in it was changed. Copy out what you need of it, drop its databases with a MongoDB client, then try again`;
    case 'mixed':
      return `An earlier load of a backup stopped halfway in this database, and somebody has made ${inTheWay(from, into)} in it since. ${/^FLUI_LOAD_DROPPING=/m.test(logs) ? 'What they made was not changed' : 'This load changed nothing of theirs'}. Copy out what you need, drop these collections with a MongoDB client, then try again: what the earlier load left is removed by itself, and until then this database is not backed up`;
    case 'unlisted':
      return 'An earlier load of a backup stopped halfway in this database, and the list of what it had put there, the table public.flui_load, was removed since. Flui cannot tell it from what others wrote, so nothing was changed. Copy out what you need, drop its databases with a MongoDB client, then try again';
    case 'taken':
      return 'The new database already has something named public.flui_load, a name Flui needs while it loads a backup. Nothing was changed. Rename it, then try again';
    case 'refused':
      return 'The new database did not accept a document or an index of this backup, so it was not restored. The backup was not changed';
    case 'room':
      return NO_ROOM;
    case 'other':
      return 'The new database stopped the load before its end, so it was not restored. The backup was not changed. The log of the new database says why';
  }
  return null;
}

/** Why a backup could not be loaded, in words a person can act on, or null. `fetched`: what whoever read it said. */
export function whyNotLoaded(logs: string, fetched = ''): string | null {
  const why = whyItEnded(logs, fetched);
  return why && [why, whatWasDropped(logs)].filter(Boolean).join('. ');
}

/** The same reason, as what it says of the backup and of the database. */
export function notLoadedError(known: string, logs: string): Error {
  const holds = /^FLUI_LOAD_HOLDS=(\S+)$/m.exec(logs)?.[1];
  if (holds) return new LoadedBeforeError(known, holds);
  return known.startsWith(DAMAGED) ||
    known.startsWith(GONE) ||
    /^FLUI_LOAD_STOPPED=(refused|version|unnamed)\b/m.test(logs)
    ? new UnusableBackupError(known)
    : new Error(known);
}

function whyItEnded(logs: string, fetched: string): string | null {
  const stopped = whyStopped(logs);
  if (stopped) return stopped;
  if (/^FLUI_LOAD_UNREAD$/m.test(logs)) {
    switch (whyUnread(fetched)) {
      case 'damaged':
        return DAMAGED;
      case 'gone':
        return GONE;
    }
    return UNREAD;
  }
  if (
    /No space left on device|could not (extend|write)|disk full|table .* is full|errno: 28/i.test(
      logs,
    )
  ) {
    return NO_ROOM;
  }
  if (
    /FLUI_LOAD_INCOMPLETE|unexpected end of file|could not read from input file|not in gzip format|crc error|invalid compressed data|does not appear to be a valid archive|input file is too short|could not uncompress|failed to authenticate decrypted block|unexpected EOF|bad magic/i.test(
      logs,
    )
  ) {
    return DAMAGED;
  }
  const missing = /extension "([^"]+)" is not available/.exec(logs)?.[1];
  if (missing) {
    return `The database uses the extension ${missing}, which the image of the new one does not have`;
  }
  const role = missingRole(logs);
  if (role) {
    return `The backup needs the role "${role}", which the new database does not have`;
  }
  return null;
}
