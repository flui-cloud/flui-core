import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import { RestoreStrategy } from '../enums/restore-job.enum';
import { ArtifactCompression } from './db-compression.util';
import { DumpContents } from './logical-dump-postgres.util';

/**
 * What a restore needs to know about an artifact when everything else is gone.
 *
 * Written onto the artifact at backup time, never re-derived. A disaster
 * restore runs when the application, its manifest and possibly its cluster no
 * longer exist, so anything the restore has to look up somewhere else is
 * something it may not find.
 */
export interface ArtifactEngineFacts {
  engine: string;
  /**
   * The database server's own version, read from the running server.
   *
   * The restore installs a catalog slug at whatever tag the seed carries at
   * that moment. A data directory does not open under a different major, so
   * without this the mismatch is discovered mid-recovery.
   */
  engineVersion?: string;
  /** The tool that wrote it, and its version. */
  tool: string;
  toolVersion?: string;
  /** Catalog slug and image tag the source ran on. */
  catalogSlug: string;
  imageTag?: string;
  /**
   * The bootstrap identities the restored instance has to be given.
   *
   * Engine-neutral keys (`user`, `database`) rather than each tool's own
   * spelling, because the restore reads them without knowing which engine
   * wrote them — and because a restored instance boots as the SOURCE's role
   * and database, which exist in the recovered data, whatever the engine.
   */
  identities: { user: string; database: string };
  /** How a dump is written, when it is not as its tool writes any other. */
  format?: string;
  /** What a logical dump holds, as counted on the server when it was taken. */
  contents?: DumpContents;
  /** Engine position the base backup ends at, when the engine has one. */
  position?: Record<string, string>;
  /**
   * The repository the backup went into and the cipher the repository itself
   * reports, relative to the destination's `pathPrefix`.
   */
  repository?: { objectKeyPrefix: string; cipher: string };
  /**
   * What the base and the logs were compressed with, read back from what the
   * tool wrote. Absent when the engine could not tell, which is not `none`.
   */
  compression?: ArtifactCompression;
}

export interface EngineEnableOptions {
  retentionFull?: number;
  generation?: string;
  /** How long a quiet database may hold committed changes before shipping them. */
  archiveTimeoutSeconds?: number;
}

/** One dump, as its backup recorded it. */
export interface DumpSource {
  sourceAppId: string;
  engineRef: string;
  destination: BackupDestinationEntity;
}

/** A moment a continuous backup can be restored to, recorded before a change. */
export interface RestorePointMark {
  /** The server's own clock at the mark, ISO-8601. */
  at: string;
  /** The engine's log position at the mark, when it has one. */
  position?: string;
}

/** A scheduled run whose base can wait: when the last one was taken, and when the next is due. */
export interface BaseNotDue {
  lastBaseAt: string;
  dueAt: string;
}

/** Where a base sits, for what is read from the storage itself. */
export interface StoredBase {
  destination: BackupDestinationEntity;
  generation?: string;
  engineRef: string;
  /** The artifact's own record of it. */
  summary?: Record<string, unknown>;
}

export interface RestoreRefusal {
  /** Why it was not restored, for the person: never a line of its log. */
  said: string;
  /** The log its copy ends in, when that is all that is missing. */
  missingLog?: string;
  /** The storage did not answer, or may not have: nothing proves that anything is missing. */
  unread?: boolean;
}

export interface StoredChanges {
  any: boolean;
  /** False only when none of them can be of after the base. */
  afterCopy: boolean;
  /** When the last of them was saved. */
  lastAt: Date | null;
}

/**
 * One continuous-backup engine.
 *
 * The class is a real thing — one application, one off-provider destination,
 * delete stops the shipping, retention counted in full backups — and all of
 * that stays true of a second engine. What differs is the tool, and only the
 * tool belongs behind this.
 *
 * Implementations must hold no engine credential: every command runs inside
 * the workload's own container, using the environment that container already
 * has. Flui supplies object-storage credentials and nothing else.
 */
/** Nobody could see how the load ended: the data may be there. */
export class LoadNotSeenError extends Error {}

/** It is the backup that does not load, however often it is tried. */
export class UnusableBackupError extends Error {}

/** The database says that a backup was already loaded whole into it. */
export class LoadedBeforeError extends Error {
  constructor(
    message: string,
    readonly engineRef: string,
  ) {
    super(message);
  }
}

/** What a database holds once a dump was loaded into it. */
export interface LoadedDump {
  /** How many tables, null when the engine could not count them. */
  tables: number | null;
  /** What is not as it was in the backup, for whoever asked: names, no values. */
  left?: string | null;
}

export interface LastChange {
  /** None was made after this. */
  at: Date;
  /** The base copy began at `at` and no change after it was replayed: the last one may be older. */
  beforeCopy: boolean;
}

export interface ContinuousBackupEngine {
  /** Matches the catalog's declared `engine:`. */
  readonly engine: string;

  /** The catalog slug a restore of this engine installs. */
  readonly catalogSlug: string;

  /**
   * Does this engine's tool expire its own repository?
   *
   * pgBackRest does, by `repo1-retention-full`, and deleting its objects from
   * outside corrupts a chain Flui does not own — so for it, retention drops
   * the stale row and leaves the data alone. An engine that answers `false`
   * has no such tool, and a sweeper that treated it the same way would delete
   * the record of a backup while leaving the backup itself in object storage,
   * paid for and pointed at by nothing.
   */
  readonly selfPrunesRepository: boolean;

  /** Prefix for the environment a restored instance is booted with. */
  readonly restoreEnvPrefix: string;

  /**
   * What the restore row says was done, in the record a person reads later.
   *
   * Per engine rather than one value for the whole class: `pg_pitr` on a
   * MariaDB recovery would be a false entry in the only place that says how
   * the data came back.
   */
  readonly restoreStrategy: RestoreStrategy;

  /**
   * Refuse before touching anything if this instance cannot do continuous
   * backup — a missing binary, a server option that needs a restart, a
   * database that is not running. The message must say which, because "it
   * failed" sends people to the wrong fix.
   */
  requireTooling(appId: string): Promise<void>;

  /** Configure shipping and prove it works, before any policy row exists. */
  enable(
    appId: string,
    destination: BackupDestinationEntity,
    opts?: EngineEnableOptions,
  ): Promise<void>;

  /**
   * Stop shipping and restore the engine's own defaults.
   *
   * Not optional cleanup: a database left shipping to a repository nothing
   * manages either retains its logs until the volume fills, or purges them on
   * a timer that knows nothing about what was saved. Both are failures of the
   * source, caused by a backup that was deleted.
   */
  disable(appId: string): Promise<void>;

  /** Take a base backup and return its engine-side reference. */
  baseBackup(appId: string, type?: 'full' | 'incr' | 'diff'): Promise<string>;

  /**
   * Which kind of base backup to take right now.
   *
   * Optional because it is only a question for engines that have more than one
   * answer. Omitting it means every backup is a full — which is the truth for
   * MariaDB, not a simplification — and keeps the retention arithmetic that
   * counts fulls out of engines that have no chain to reason about.
   */
  chooseBackupType?(
    appId: string,
    fullEveryDays: number,
  ): Promise<'full' | 'incr' | 'diff'>;

  /**
   * For engines whose only base is a full one: whether a scheduled run can
   * leave the base for later, because the last one is recent and the logs
   * that bring it forward are reaching the repository.
   *
   * `null` means a base is due — including whenever the engine cannot show
   * that the logs are reaching the repository, because a run that skipped
   * the base then would report protection that may have stopped.
   */
  baseNotDue?(appId: string, everyDays: number): Promise<BaseNotDue | null>;

  /**
   * Why the changes made after a base are not reaching the repository, in
   * words for the database's owner, or null. Only for an engine whose log is
   * carried by a second process, which can stop while bases keep succeeding.
   */
  logShippingProblem?(appId: string): Promise<string | null>;

  /** What the owner of the database should look at, though its backup works. Throws when nobody could look. */
  storageNotice?(appId: string): Promise<string | null>;

  /**
   * What was saved after a base, read from the storage itself, so also when
   * the database is gone. Throws when it cannot be read.
   */
  changesInStorage?(appId: string, base: StoredBase): Promise<StoredChanges>;

  /**
   * Whether the storage itself confirms that `log`, the one this base ends in,
   * is not there and that no later base is. Throws when it cannot be read.
   */
  copyStandsAlone?(
    appId: string,
    base: StoredBase,
    log: string,
  ): Promise<boolean>;

  /**
   * Why the data was not laid down, seen in what laid it down; 'laid' once a
   * later start did, null when there is nothing to say. Asked all along the
   * restore: some engines say it once, and their next start complains of what
   * the first one left instead.
   */
  restoreRefused?(
    restoredAppId: string,
  ): Promise<RestoreRefusal | 'laid' | null>;

  /**
   * Where this engine's objects live, relative to the destination's own
   * `pathPrefix`.
   *
   * Relative because `getUsage()` and `listObjects()` re-prepend the prefix; a
   * location row that repeated it would point one level too deep and report a
   * backup as missing.
   *
   * `generation` separates one life of a data directory from the next. An
   * engine whose log names restart from the beginning on a fresh volume — as
   * MariaDB's binary logs do — would otherwise write file names the repository
   * already holds from the previous life, with different contents behind them.
   * Engines whose names are unique across lifetimes ignore it.
   */
  artifactObjectPrefix(appId: string, generation?: string): string;

  /**
   * The object keys one artifact owns, in the order they must be deleted.
   *
   * Only for engines that do not expire their own repository; the others must
   * not have their objects touched from outside. Returned as keys rather than
   * deleted here so the engine owns the layout and the caller owns the
   * deleting — with its rules about what may be deleted unattended.
   *
   * Order is part of the contract, and it is the reverse of the upload. A base
   * becomes visible to readers when its position file lands, so removing that
   * file first takes the whole base out of view in one operation; the other
   * order leaves, on any interruption, a base every reader still believes in
   * and no reader can fetch.
   */
  artifactObjectKeys?(
    appId: string,
    engineRef: string,
    generation?: string,
  ): string[];

  /**
   * A fresh repository generation, when this engine needs one.
   *
   * Called once when protection is turned on, and again whenever the data
   * directory being protected is a new one — a restore, a lost volume, a
   * rebuild onto another cluster. Engines that cannot collide with their own
   * past return `undefined` and keep a flat layout.
   */
  mintGeneration?(): string;

  /**
   * Resolves once the database can be written to, not merely connected to.
   *
   * Readiness is `pg_isready`, which answers while the server is still
   * replaying WAL in hot standby — and `stanza-create` needs a primary. An
   * engine whose restore finishes before the container is Ready has nothing to
   * wait for and may leave this out.
   */
  awaitWritable?(appId: string): Promise<void>;

  /**
   * Whether a restore given neither a moment nor a backup replays everything
   * in the repository. When it does not, "everything" has to be asked for as a
   * moment.
   */
  readonly replaysToEndWithoutTarget: boolean;

  /**
   * Whether a restored instance stopped because its recovery reached the end
   * of the archive before the moment asked for — that is, nothing archived
   * happened after it. Engines that simply replay up to the moment leave it
   * out.
   */
  endedBeforeTarget?(restoredAppId: string): Promise<boolean>;

  /**
   * When the last change a restored instance has was made, asked before its
   * keys are taken back; null when it cannot tell. Only for engines that
   * replay to the end of the archive.
   */
  lastChangeOf?(restoredAppId: string): Promise<LastChange | null>;

  /**
   * Why a restored instance never started, in words a person can act on, read
   * from what the engine printed; null when it printed nothing recognisable.
   */
  restoreFailure?(restoredAppId: string): Promise<string | null>;

  /**
   * The recoverable window, read from what actually reached the repository.
   *
   * With an artifact's summary, it answers for the repository that artifact
   * was written into, or throws when the live instance ships elsewhere.
   */
  info(
    appId: string,
    artifactSummary?: Record<string, unknown>,
  ): Promise<{
    latestLabel: string | null;
    oldestRecoverable: string | null;
    newestRecoverable: string | null;
    /** Base backups the repository holds — zero means nothing to replay onto. */
    backupCount: number;
    /** What the newest base occupies in the repository, when the engine says. */
    latestSizeBytes?: number | null;
  }>;

  /** Everything the artifact must carry for a restore years from now. */
  describeForArtifact(appId: string): Promise<ArtifactEngineFacts>;

  /**
   * Environment a restored instance is booted with.
   *
   * `restoreSet` names a specific base backup when the caller has resolved one;
   * omitted, the engine replays to `recoveryTargetTime` instead. The two are
   * alternatives, which is why neither is required.
   */
  buildRestoreEnv(
    sourceAppId: string,
    destination: BackupDestinationEntity,
    recoveryTargetTime?: Date,
    restoreSet?: string,
    /** The repository generation the artifact was written into. */
    generation?: string,
    /** The artifact's `manifestSummary`: which repository, and its cipher. */
    artifactSummary?: Record<string, unknown>,
  ): Record<string, string>;

  /**
   * Delete this application's plaintext copies once `latest` shows an
   * encrypted full backup exists. Idempotent; a no-op until then.
   */
  retirePlaintext?(appId: string, latest: BackupArtifactEntity): Promise<void>;

  /**
   * The source's own role and database, spelled the way this engine's image
   * expects to receive them.
   *
   * A restored instance must boot as the identities that exist in the
   * recovered data. MariaDB's entrypoint exits with `Unknown database` when
   * told to open one the restore did not contain, so this is not a nicety.
   */
  identityEnv(identities: {
    user: string;
    database: string;
  }): Record<string, string>;

  /**
   * What a restored database is booted with beside the restore itself, so that
   * it takes nothing meant for the original, which may still be running.
   */
  besideOriginalEnv?(): Record<string, string>;

  /**
   * Put the restored instance's own credentials back, once it is up.
   *
   * Optional because not every engine can wait until then. A recovered data
   * directory carries the SOURCE's accounts, so the generated password of the
   * new install does not open it; Postgres can fix that afterwards over a
   * local socket that needs no password, while MariaDB has no equivalent and
   * does it during the restore itself, before the server ever accepts a
   * connection.
   *
   * `stopped` says why the restore will not get any further, or null while it
   * may. Rejects only when the data did not come back, or nobody could tell.
   * Once it is back a step that fails is retried, then told: it resolves with
   * what the person has to know, or do, about the result.
   */
  reconcileAfterRestore?(
    newAppId: string,
    stopped?: () => Promise<string | null>,
  ): Promise<string | null | void>;

  /**
   * Whether a restore can stop at a moment between two backups. An engine
   * that answers `false` restores exactly what one backup holds.
   */
  readonly pointInTime?: boolean;

  /**
   * Record the current moment as a restore target and push the log that holds
   * it off the cluster now rather than at the next segment switch, so a
   * restore point taken before a deploy survives losing the volume right
   * after it. Only for engines that restore to a moment.
   */
  markRestorePoint?(appId: string, label: string): Promise<RestorePointMark>;

  /**
   * Put the backup's data into a database that was installed empty.
   *
   * For engines whose backup is loaded through the server rather than laid
   * down as a data directory before it boots: the new install needs no
   * restore mode, and the load is a step of its own.
   *
   */
  loadIntoRestored?(
    newAppId: string,
    source: DumpSource & {
      /** The server's version when the dump was taken, when it was recorded. */
      engineVersion?: string;
      /** The new database signs in with the names of the source: what belonged to its other roles stays theirs. */
      sameNames?: boolean;
      /** Leaves for a while what `loadedAlready` reads, until `forgetLoad`. */
      leaveSign?: boolean;
    },
    /** Throws when another worker took the restore over: nothing is loaded, or stopped, by two. */
    assertCurrent?: () => Promise<void>,
  ): Promise<LoadedDump>;

  /**
   * What a load left behind when it ended and Flui stopped before writing it
   * down, or null when nothing says that it ended.
   */
  loadedAlready?(
    newAppId: string,
    engineRef: string,
  ): Promise<LoadedDump | null>;

  /** What the running database holds now, or null when it cannot be read. */
  holds?(appId: string): Promise<{ tables: number; bytes?: number } | null>;

  /** Once it is written down that it was loaded. */
  forgetLoad?(newAppId: string): Promise<void>;

  /**
   * What a job needs in its environment to read one dump, for whoever loads it
   * somewhere else. Only for engines that have `loadIntoRestored`.
   */
  dumpReader?(source: DumpSource): Promise<Record<string, string>>;

  /**
   * What a job needs to store one dump, always encrypted, under the name given
   * for it: written twice it is one. Only for engines that have `dumpReader`.
   */
  dumpWriter?(source: DumpSource): Promise<Record<string, string>>;
}
