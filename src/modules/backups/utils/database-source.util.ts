import type { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import type { BackupDestinationEntity } from '../entities/backup-destination.entity';
import type { ContinuousBackupEngine } from '../services/continuous-backup-engine.interface';
import { contentsOf } from './backup-contents.util';
import { DatabaseSource, Held, newerOf } from './ferretdb-source.util';

/** The backup a database has of its own, or why it is of no use. */
export interface OwnBackup {
  artifact?: BackupArtifactEntity;
  destination?: BackupDestinationEntity;
  engine?: ContinuousBackupEngine;
  why?: string;
}

export interface DatabaseDump extends DatabaseSource {
  artifact: BackupArtifactEntity;
  destination: BackupDestinationEntity;
  engine: ContinuousBackupEngine;
}

export interface DatabaseCopy extends DatabaseSource {
  artifact: BackupArtifactEntity;
}

/** What a database with nothing in it takes already: measured on each engine, rounded up. */
const EMPTY: Record<string, number> = {
  'postgres-dump': 8_000_000,
  'mariadb-dump': 0,
};
/** Less may be tables without rows: 40 of them, with their indexes, take 2.7 MB. */
const TELLING = 3_000_000;

const dataBytes = (engine: string, held?: Held): number | undefined =>
  held?.bytes === undefined || EMPTY[engine] === undefined
    ? undefined
    : Math.max(0, held.bytes - EMPTY[engine]);

const heldBy = ({ artifact }: DatabaseDump): Held | undefined =>
  contentsOf(artifact.manifestSummary);
const sizeOf = (dump: DatabaseDump): number | undefined =>
  dataBytes(dump.engine.engine, heldBy(dump));

/** Known to hold no tables, or so little that they may be all there is. */
const isBare = (dump: DatabaseDump): boolean =>
  heldBy(dump)?.tables === 0 || sizeOf(dump) < TELLING;

const isUnderHalf = (later: DatabaseDump, earlier?: DatabaseDump): boolean => {
  const before = earlier && sizeOf(earlier);
  return before >= TELLING && sizeOf(later) * 2 < before;
};

/** Why a dump taken after a rebuild that did not end may not have the data, or nothing when it seems to. */
function doubtOf(
  later: DatabaseDump,
  earlier: DatabaseDump | undefined,
): string | undefined {
  const held = heldBy(later);
  if (!held) return 'it does not say what it holds';
  if (held.tables === 0) return 'it holds no tables';
  const size = sizeOf(later);
  if (size === undefined) return 'its size was not recorded';
  if (size < TELLING) {
    return 'it is so small that it may hold tables without their rows';
  }
  if (!earlier) return 'there is no dump from before to compare its size with';
  const before = sizeOf(earlier);
  if (before === undefined) {
    return 'the size of the dump from before was not recorded';
  }
  if (before < TELLING) {
    return 'the dump from before is too small to compare its size with';
  }
  return isUnderHalf(later, earlier)
    ? 'it is less than half the size of the dump from before'
    : undefined;
}

const AFTER = 'was taken after a rebuild that did not end';

export interface ChosenSource {
  from: 'dump' | 'volume' | null;
  dump?: DatabaseDump;
  copy?: DatabaseCopy;
  /** What to know of the backups that are not used. */
  notes: string[];
  /** The same of the copies of the volume. */
  left: string[];
  /** The dump it uses may be of a database without its data, and nothing better can be read. */
  isDoubtful?: boolean;
}

const NOT_WHOLE =
  'Flui does not know whether that copy holds the whole database';

/** Of a copy that is passed over whatever is in it. */
export const notUsed = ({ label, isSure }: DatabaseCopy): string =>
  `${label} is not used${isSure ? '' : `, and ${NOT_WHOLE}`}`;

/**
 * One of the two, never both, and the newest. What was taken after a rebuild
 * that did not end may be of a database without its data: it is used when it is
 * about as large as the dump from before, or when there is nothing from before.
 * A copy has no size to compare, and gives way to more than tables without rows.
 */
export function chooseDatabaseSource({
  dumps,
  copies,
  since,
}: {
  /** Those that can be read, newest first. */
  dumps: DatabaseDump[];
  copies: DatabaseCopy[];
  since?: Date;
}): ChosenSource {
  const isLater = ({ at }: DatabaseSource) => !!since && new Date(at) > since;
  const later = dumps.find(isLater);
  const dump = dumps.find((d) => !isLater(d));
  const copy = copies.find((c) => !isLater(c));
  const laterCopy = copies.find(isLater);
  const from = newerOf(dump, copy);
  const notCopied = (
    c: DatabaseCopy | undefined,
    why = c?.isSure ? '' : `, because ${NOT_WHOLE}`,
  ) => (c ? [`${c.label} is not used${why}`] : []);
  const unknown = notCopied(
    laterCopy,
    `, because it ${AFTER} and does not say what it holds`,
  );

  const doubt = later && doubtOf(later, dump);
  const isWorthMore =
    !!later && sizeOf(later) >= TELLING && !isUnderHalf(later, dump);
  // Of two that nobody can vouch for, the newer.
  const isNoBetter =
    !from ||
    (from === 'volume' &&
      (isWorthMore || (!copy.isSure && later && !isBare(later))));
  if (later && (isNoBetter || !doubt)) {
    return {
      from: 'dump',
      dump: later,
      notes: [
        ...(doubt ? [`${later.label} ${AFTER}, and ${doubt}`] : []),
        ...(dump
          ? [
              `${dump.label} is not used, because a newer one is at least half its size`,
            ]
          : []),
      ],
      left: [...unknown, ...notCopied(copy)],
      isDoubtful: !!doubt,
    };
  }
  const passed = later
    ? [`${later.label} is not used, because it ${AFTER} and ${doubt}`]
    : [];
  if (from === 'dump') {
    return {
      from,
      dump,
      notes: passed,
      left: [...unknown, ...notCopied(copy)],
    };
  }
  if (from === 'volume') {
    return {
      from,
      copy,
      notes: [
        ...(copy.isSure ? [] : [NOT_WHOLE]),
        ...passed,
        ...(dump
          ? [`${dump.label} is not used, because the copy is newer`]
          : []),
      ],
      left: unknown,
    };
  }
  return { from: null, copy: laterCopy, notes: [], left: unknown };
}

/** Whether it holds data that the load that failed did not leave there. */
export function isDataSince(
  engine: string,
  left: Held,
  now: Held | null | undefined,
): boolean {
  const size = dataBytes(engine, now);
  if (!now?.tables || size === undefined || size < TELLING) return false;
  return (
    now.tables !== left.tables ||
    size - (dataBytes(engine, left) ?? 0) >= TELLING
  );
}

export const notLoadedOver = (
  { tables, bytes }: Held,
  engineRef: string,
  slug: string,
): string =>
  `the database holds data that the failed load of the dump ${engineRef} did not leave there ` +
  `(${tables} table(s), ${Math.round(bytes / 1e6)} MB), so nothing was loaded over it, and the dump is kept. ` +
  'To load the dump, empty the database and run the rebuild again. ' +
  'To keep what it holds, leave it as it is: this rebuild then stays unfinished for it. ' +
  `A rebuild leaves out an application that is stopped: \`flui app stop ${slug}\`, run the rebuild, then \`flui app start ${slug}\``;

export const WHICH_VOLUME =
  'Flui cannot tell which of its volumes holds the database';
