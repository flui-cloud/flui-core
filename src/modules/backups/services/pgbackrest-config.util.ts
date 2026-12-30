/* eslint-disable sonarjs/function-return-type --
   What they return is one union, told apart by whoever reads it. */
import { NOT_LAID_DOWN, STORAGE_UNREAD } from '../utils/restore-reasons.util';
import type {
  LastChange,
  RestoreRefusal,
} from './continuous-backup-engine.interface';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { PG_COMPRESS_LEVEL, PG_COMPRESS_TYPE } from './db-compression.util';
import {
  RESTORE_POINT_MARKER,
  restorePointLabel,
} from '../utils/restore-point.util';
import {
  PG_REPO_CIPHER,
  REPO_PATH_MARKER,
  assertConfigValue,
  repoPathIn,
} from './pgbackrest-repo.util';

export const DATABASE_NOT_RUNNING =
  'This database is not running, so continuous backup cannot be set ' +
  'up on it. Start it and try again.';

export const NO_PGBACKREST =
  'This database cannot do continuous backup: its image does not ship ' +
  'pgBackRest. Continuous backup (WAL shipping and point-in-time ' +
  'recovery) needs a database installed from the Flui catalog. For a ' +
  'database running from another image, take backups of its volume ' +
  'instead.';

const DEFAULT_PGDATA = '/var/lib/postgresql/data/pgdata';
export const PGBACKREST_STANZA = 'main';
const LAST_ARCHIVED_MARKER = 'FLUI_LAST_ARCHIVED=';
const LAST_CHANGE_MARKER = 'FLUI_LAST_CHANGE=';
const NONE_SINCE_MARKER = 'FLUI_NONE_SINCE=';
// WAL replay keeps running well past the pod turning Ready on big restores.
export const RESTORE_RECONCILE_POLL_INTERVAL_MS = 5_000;
export const RESTORE_RECONCILE_TIMEOUT_MS = 30 * 60 * 1000;
export const RECOVERY_ENDED_BEFORE_TARGET =
  /recovery ended before configured recovery target was reached/;

/**
 * The longest a quiet database holds committed changes before shipping them.
 *
 * Every forced switch archives a whole 16 MB segment, zero-padded past the
 * last write. Compressed that padding is small (measured on PG 17: ~16.7 KB
 * per segment with gzip, ~1 KB with zstd) but it is paid once per interval
 * with any write at all, together with an S3 PUT and a listing. At 60 s a
 * trickle of writes meant 1440 segments a day; 300 s is 288, for an RPO of
 * five minutes on the loss of the volume itself.
 */
export const DEFAULT_ARCHIVE_TIMEOUT_SECONDS = 300;
export const MIN_ARCHIVE_TIMEOUT_SECONDS = 60;
export const MAX_ARCHIVE_TIMEOUT_SECONDS = 3600;

export function archiveTimeoutSeconds(requested?: number): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) {
    return DEFAULT_ARCHIVE_TIMEOUT_SECONDS;
  }
  return Math.min(
    MAX_ARCHIVE_TIMEOUT_SECONDS,
    Math.max(MIN_ARCHIVE_TIMEOUT_SECONDS, Math.round(requested)),
  );
}

export interface PgBackrestTarget {
  kubeconfig: string;
  namespace: string;
  labelSelector: string;
  container: string;
  pgdata: string;
  pgUser: string;
  pgDb: string;
  confPath: string;
}

export interface PgBackupInfo {
  /** Newest backup label, or null when the repo has no backups yet. */
  latestLabel: string | null;
  /**
   * Recoverable window: from the end of the oldest base to the last WAL
   * segment that reached the repository (the last base's end when the server
   * cannot say).
   */
  oldestRecoverable: string | null;
  newestRecoverable: string | null;
  /** Completion time of the most recent FULL backup (drives full cadence). */
  lastFullAt: string | null;
  backupCount: number;
  /** What the newest backup occupies in the repository, compressed. */
  latestSizeBytes?: number | null;
}

interface PgBackrestInfoBackup {
  label?: string;
  type?: string;
  timestamp?: { start?: number; stop?: number };
  info?: { repository?: { size?: number; delta?: number } };
}

function pvcRoot(pgdata: string): string {
  const idx = pgdata.lastIndexOf('/');
  return idx > 0 ? pgdata.slice(0, idx) : '/var/lib/postgresql/data';
}

export function pgbackrestTargetFor(
  app: ApplicationEntity,
  kubeconfig: string,
): PgBackrestTarget {
  const envValue = (name: string) =>
    app.env?.find((e) => e.name === name)?.value;
  const pgdata = envValue('PGDATA') ?? DEFAULT_PGDATA;
  const pgUser = envValue('POSTGRES_USER') ?? 'postgres';
  const pgDb = envValue('POSTGRES_DB') ?? pgUser;
  return {
    kubeconfig,
    namespace: app.k8sNamespace,
    labelSelector: `flui-app-id=${app.id}`,
    container: app.slug,
    pgdata,
    pgUser,
    pgDb,
    confPath: `${pvcRoot(pgdata)}/pgbackrest.conf`,
  };
}

export function s3EndpointHost(endpoint: string): string {
  return endpoint.replace(/^https?:\/\//, '');
}

export function buildPgbackrestConf(args: {
  dest: BackupDestinationEntity;
  target: PgBackrestTarget;
  repositoryPrefix: string;
  retentionFull: number;
  cipherPass: string;
  accessKey: string;
  secretKey: string;
}): string {
  const { dest, target } = args;
  const uriStyle = dest.forcePathStyle ? 'path' : 'host';
  return [
    '[global]',
    'repo1-type=s3',
    // The flui-postgres image ships ca-certificates so the S3 endpoint cert
    // is verified (no verify-tls=n).
    'repo1-storage-ca-file=/etc/ssl/certs/ca-certificates.crt',
    `repo1-s3-endpoint=${s3EndpointHost(dest.endpoint)}`,
    `repo1-s3-bucket=${dest.bucket}`,
    `repo1-s3-region=${dest.region}`,
    `repo1-s3-key=${args.accessKey}`,
    `repo1-s3-key-secret=${args.secretKey}`,
    `repo1-s3-uri-style=${uriStyle}`,
    `repo1-path=${repoPathIn(dest.pathPrefix, args.repositoryPrefix)}`,
    `repo1-cipher-type=${PG_REPO_CIPHER}`,
    `repo1-cipher-pass=${assertConfigValue('The destination passphrase', args.cipherPass)}`,
    `repo1-retention-full=${args.retentionFull}`,
    'repo1-retention-archive-type=full',
    // Bundle many small relation files into few S3 objects — without this a
    // fresh cluster's ~1000+ files upload one PUT at a time (minutes → ~1min).
    'repo1-bundle=y',
    // Needs repo1-bundle and pgBackRest >= 2.46. An incremental then stores
    // the changed blocks of a file instead of the whole file.
    'repo1-block=y',
    `compress-type=${PG_COMPRESS_TYPE}`,
    `compress-level=${PG_COMPRESS_LEVEL}`,
    'process-max=4',
    'start-fast=y',
    'log-level-console=info',
    '',
    `[${PGBACKREST_STANZA}]`,
    `pg1-path=${target.pgdata}`,
    // pgBackRest connects to Postgres to verify a primary; the maintenance
    // role/db is the app's own user, not the default 'postgres'.
    `pg1-user=${target.pgUser}`,
    `pg1-database=${target.pgDb}`,
    '',
  ].join('\n');
}

const pgbackrest = (target: PgBackrestTarget): string =>
  `gosu postgres pgbackrest --config=${target.confPath} --stanza=${PGBACKREST_STANZA}`;

const psqlAdmin = (target: PgBackrestTarget): string =>
  `gosu postgres psql -U ${target.pgUser} -d ${target.pgDb} -v ON_ERROR_STOP=1 -c`;

export const NOT_IN_RECOVERY_SCRIPT = `gosu postgres psql -U "$POSTGRES_USER" -d postgres -tAc 'SELECT NOT pg_is_in_recovery()' 2>/dev/null || true`;

export const RESET_SUPERUSER_PASSWORD_SCRIPT = String.raw`printf '%s\n' "ALTER ROLE \"$POSTGRES_USER\" WITH PASSWORD :'pw';" | gosu postgres psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -v pw="$POSTGRES_PASSWORD"`;

export const LOGICAL_WORKERS = 'max_logical_replication_workers';

/**
 * Turns off what the original subscribes to and lets go of its place in the
 * publisher's log, then lets a next start follow subscriptions again, with the
 * setting the original had. Can be run again.
 */
export const QUIET_SUBSCRIPTIONS_SCRIPT = [
  'set -e',
  'ask() { PGDATABASE="$1" gosu postgres psql -X -qtA -U "$POSTGRES_USER" -v ON_ERROR_STOP=1 -f -; }',
  `echo "SELECT DISTINCT d.datname FROM pg_subscription s JOIN pg_database d ON d.oid = s.subdbid" | ask postgres > /tmp/flui-subscribed`,
  'while IFS= read -r db; do',
  '  ask "$db" <<\'SQL\'',
  String.raw`SELECT format('ALTER SUBSCRIPTION %I DISABLE', subname) FROM pg_subscription JOIN pg_database d ON d.oid = subdbid WHERE d.datname = current_database() AND subenabled \gexec`,
  String.raw`SELECT format('ALTER SUBSCRIPTION %I SET (slot_name = NONE)', subname) FROM pg_subscription JOIN pg_database d ON d.oid = subdbid WHERE d.datname = current_database() AND subslotname IS NOT NULL \gexec`,
  "SELECT 'FLUI_SUBSCRIPTION=' || subname || ' in ' || d.datname FROM pg_subscription JOIN pg_database d ON d.oid = subdbid WHERE d.datname = current_database() ORDER BY 1;",
  'SQL',
  'done < /tmp/flui-subscribed',
  'rm -f /tmp/flui-subscribed',
  String.raw`SET="$(echo "SELECT setting FROM pg_file_settings WHERE name = '${LOGICAL_WORKERS}' AND sourcefile LIKE '%postgresql.auto.conf' ORDER BY seqno DESC LIMIT 2" | ask postgres | tr '\n' ' ')"`,
  'case "$SET" in',
  `  "0 ") echo "ALTER SYSTEM RESET ${LOGICAL_WORKERS}" | ask postgres ;;`,
  `  "0 "*) echo "ALTER SYSTEM SET ${LOGICAL_WORKERS} = '$(echo "$SET" | cut -d' ' -f2)'" | ask postgres ;;`,
  'esac',
  'echo FLUI_QUIET',
].join('\n');

/** Said to whoever restored it: the copy is a database of its own from here. */
export function subscriptionsNote(out: string): string | null {
  const names = [...out.matchAll(/^FLUI_SUBSCRIPTION=(.+)$/gm)].map(
    (m) => m[1],
  );
  if (!names.length) return null;
  return (
    `What the original subscribes to is off in the new database (${names.join(', ')}), so that it takes no change meant for the original. ` +
    'To follow the same publications, give each subscription a slot of its own and turn it on.'
  );
}

export const SUBSCRIPTIONS_HELD =
  `Flui could not check whether the new database subscribes to other ones, so it follows none: ${LOGICAL_WORKERS} is 0. ` +
  'Turn off the subscriptions it should not have before you reset it.';

/** The restore read its storage with keys it wrote beside the data; a primary has no more use for them. */
export const FORGET_RESTORE_SOURCE_SCRIPT = [
  'set -e',
  String.raw`printf 'ALTER SYSTEM RESET %s;\n' restore_command recovery_target recovery_target_time recovery_target_action | gosu postgres psql -X -q -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1`,
  'gosu postgres psql -X -q -U "$POSTGRES_USER" -d postgres -c "SELECT pg_reload_conf()" >/dev/null',
  'rm -f "$(dirname "$PGDATA")/pgbackrest.restore.conf"',
].join('\n');

export const PGBACKREST_PRESENT_SCRIPT =
  'command -v pgbackrest >/dev/null 2>&1 && echo yes || echo no';

export const PGBACKREST_VERSION_COMMAND = String.raw`pgbackrest version | awk "{print \$2}"`;

export function serverVersionCommand(target: PgBackrestTarget): string {
  return `gosu postgres psql -U ${target.pgUser} -d ${target.pgDb} -tAc "SHOW server_version"`;
}

export function infoJsonCommand(target: PgBackrestTarget): string {
  return `${pgbackrest(target)} info --output=json`;
}

export function manifestCompressionCommand(
  target: PgBackrestTarget,
  label: string,
): string {
  return `${pgbackrest(target)} repo-get backup/${PGBACKREST_STANZA}/${label}/backup.manifest | grep -E '^option-compress-(type|level)='`;
}

export function enableScript(
  target: PgBackrestTarget,
  conf: string,
  archiveTimeout: number,
): string {
  const confB64 = Buffer.from(conf, 'utf-8').toString('base64');
  const archiveCommand = `pgbackrest --config=${target.confPath} --stanza=${PGBACKREST_STANZA} archive-push %p`;
  return [
    'set -e',
    'umask 077',
    `echo ${confB64} | base64 -d > ${target.confPath}`,
    `chown postgres:postgres ${target.confPath}`,
    `chmod 600 ${target.confPath}`,
    `${pgbackrest(target)} --log-level-console=info stanza-create`,
    `${psqlAdmin(target)} "ALTER SYSTEM SET archive_command = '${archiveCommand}';"`,
    // Without archive_timeout WAL only ships on 16MB segment switches — on a
    // quiet database the recoverable edge can lag hours behind "now".
    `${psqlAdmin(target)} "ALTER SYSTEM SET archive_timeout = '${archiveTimeout}s';"`,
    `${psqlAdmin(target)} "SELECT pg_reload_conf();"`,
  ].join('\n');
}

export function disableScript(target: PgBackrestTarget): string {
  return [
    'set -e',
    `${psqlAdmin(target)} "ALTER SYSTEM SET archive_command = '/bin/true';"`,
    `${psqlAdmin(target)} "ALTER SYSTEM RESET archive_timeout;"`,
    `${psqlAdmin(target)} "SELECT pg_reload_conf();"`,
  ].join('\n');
}

export function baseBackupScript(
  target: PgBackrestTarget,
  type: 'full' | 'incr' | 'diff',
): string {
  return [
    'set -e',
    `${pgbackrest(target)} --type=${type} --log-level-console=info backup`,
  ].join('\n');
}

export function markRestorePointScript(
  target: PgBackrestTarget,
  label: string,
): string {
  const psql = `gosu postgres psql -U ${target.pgUser} -d ${target.pgDb} -v ON_ERROR_STOP=1 -tA`;
  return [
    'set -e',
    `MARK="$(${psql} -F ' ' -c "SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint, pg_create_restore_point('${restorePointLabel(label)}')")"`,
    `${psql} -c "SELECT pg_switch_wal()" >/dev/null`,
    `echo "${RESTORE_POINT_MARKER}$MARK"`,
  ].join('\n');
}

/**
 * Where a recovery ended. The server names the last commit it replayed, and
 * forgets it when it starts again: naming none means that none came after the
 * base copy only while it is the one that took that copy up, which is when
 * Postgres renames its label. The checkpointer of that start is older than the
 * renaming; a newer one betrays every other start, those that follow a crash of
 * one of its processes included.
 */
export function lastChangeScript(target: PgBackrestTarget): string {
  const psql = `gosu postgres psql -U ${target.pgUser} -d ${target.pgDb} -v ON_ERROR_STOP=1 -tA -F ' '`;
  return [
    `SAID="$(${psql} -c "SELECT coalesce(ceil(extract(epoch from pg_last_xact_replay_timestamp()) * 1000)::bigint::text, '-'), (SELECT floor(extract(epoch from max(backend_start)))::bigint FROM pg_stat_activity WHERE backend_type = 'checkpointer')")" || exit 1`,
    'COMMIT="${SAID% *}"; UP="${SAID#* }"',
    `[ "$COMMIT" = - ] || { echo "${LAST_CHANGE_MARKER}$COMMIT"; exit 0; }`,
    'LABEL="$PGDATA/backup_label.old"',
    'TAKEN_UP="$(stat -c %Z "$LABEL" 2>/dev/null)" || exit 0',
    `[ -n "$UP" ] && [ "$UP" -le "$TAKEN_UP" ] || exit 0`,
    String.raw`BASE="$(sed -n 's/^START TIME: //p' "$LABEL")"`,
    'BASE="$(date -d "${BASE:-none}" +%s 2>/dev/null)" || exit 0',
    `echo "${NONE_SINCE_MARKER}$BASE"`,
  ].join('\n');
}

export function parseLastChange(out: string): LastChange | null {
  const number = (marker: string) =>
    Number(new RegExp(String.raw`^${marker}(\d+)$`, 'm').exec(out)?.[1]);
  const commit = number(LAST_CHANGE_MARKER);
  if (commit > 0) return { at: new Date(commit), beforeCopy: false };
  // Written to the second, so it may have begun at the end of it.
  const base = number(NONE_SINCE_MARKER) * 1000 + 999;
  return base > 0 ? { at: new Date(base), beforeCopy: true } : null;
}

export function infoScript(target: PgBackrestTarget): string {
  return [
    infoJsonCommand(target),
    `echo "${REPO_PATH_MARKER}$(sed -n 's/^repo1-path=//p' ${target.confPath})"`,
    `echo "${LAST_ARCHIVED_MARKER}$(gosu postgres psql -U ${target.pgUser} -d ${target.pgDb} -tAc "SELECT CASE WHEN current_setting('archive_command') LIKE '%pgbackrest%' THEN floor(extract(epoch from last_archived_time)) END FROM pg_stat_archiver" 2>/dev/null)"`,
  ].join('\n');
}

export function pgRestoreEnv(args: {
  dest: BackupDestinationEntity;
  repository: { objectKeyPrefix: string; encrypted: boolean };
  accessKey: string;
  secretKey: string;
  passphrase: string | null | undefined;
  recoveryTargetTime?: Date | null;
  restoreSet?: string | null;
}): Record<string, string> {
  const { dest, repository } = args;
  const env: Record<string, string> = {
    FLUI_PG_RESTORE: '1',
    FLUI_PG_S3_ENDPOINT: s3EndpointHost(dest.endpoint),
    FLUI_PG_S3_BUCKET: dest.bucket,
    FLUI_PG_S3_REGION: dest.region,
    FLUI_PG_S3_KEY: args.accessKey,
    FLUI_PG_S3_KEY_SECRET: args.secretKey,
    FLUI_PG_S3_URI_STYLE: dest.forcePathStyle ? 'path' : 'host',
    FLUI_PG_S3_PATH: repoPathIn(dest.pathPrefix, repository.objectKeyPrefix),
  };
  if (repository.encrypted) {
    if (!args.passphrase) {
      throw new Error(
        'This backup is encrypted, and its destination no longer holds the passphrase it was encrypted with',
      );
    }
    env.FLUI_PG_CIPHER_PASS = assertConfigValue(
      'The destination passphrase',
      args.passphrase,
    );
  }
  if (args.recoveryTargetTime) {
    env.FLUI_PG_RESTORE_TARGET = toPgTimeTarget(args.recoveryTargetTime);
  } else if (args.restoreSet) {
    env.FLUI_PG_RESTORE_SET = args.restoreSet;
  }
  return env;
}

/** pgBackRest --target format: 'YYYY-MM-DD HH:MM:SS+00' (UTC). */
export function toPgTimeTarget(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ') + '+00';
}

const EMPTY_INFO: PgBackupInfo = {
  latestLabel: null,
  oldestRecoverable: null,
  newestRecoverable: null,
  lastFullAt: null,
  backupCount: 0,
};

export function parsePgbackrestInfo(json: string): PgBackupInfo {
  let stanzas: unknown;
  try {
    stanzas = JSON.parse(json);
  } catch {
    return { ...EMPTY_INFO };
  }
  const stanza = Array.isArray(stanzas)
    ? (stanzas.find((s: { name?: string }) => s?.name === PGBACKREST_STANZA) as
        | { backup?: PgBackrestInfoBackup[] }
        | undefined)
    : undefined;
  const backups = stanza?.backup ?? [];
  if (backups.length === 0) return { ...EMPTY_INFO };
  const toIso = (epoch?: number): string | null =>
    typeof epoch === 'number' ? new Date(epoch * 1000).toISOString() : null;
  const first = backups[0];
  const last = backups.at(-1);
  let lastFull: PgBackrestInfoBackup | undefined;
  for (let i = backups.length - 1; i >= 0; i--) {
    if (backups[i].type === 'full') {
      lastFull = backups[i];
      break;
    }
  }
  return {
    latestLabel: last.label ?? null,
    // Consistency is only reached at the END of the oldest base backup —
    // targets inside its start..stop window are not recoverable.
    oldestRecoverable: toIso(first.timestamp?.stop),
    newestRecoverable: toIso(last.timestamp?.stop),
    lastFullAt: toIso(lastFull?.timestamp?.stop),
    backupCount: backups.length,
    latestSizeBytes:
      last.info?.repository?.delta ?? last.info?.repository?.size ?? null,
  };
}

export const PG_KEYS_REFUSED =
  /failed with 40[13]\b|AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch/;
export const PG_NO_ANSWER =
  /failed with (5\d\d|429)\b|HostConnectError|unable to connect|unable to get address|timed? ?out|TlsError|ServiceError/i;

/** The errors of pgBackRest a person can act on, never as it printed them. */
const PG_SAID: Array<[RegExp, string]> = [
  // An encrypted repository read without its key fails on the first file it
  // opens, and only an image older than encrypted backups leaves the key out.
  [
    /FormatError\] unable to load info file .*\/encrypted\//,
    'This backup is encrypted and the PostgreSQL image the restore ran could not open it: update the flui-postgres image to a release that restores encrypted backups, then restore again.',
  ],
  [
    /No space left on device/i,
    'There is no room for the data on the new database.',
  ],
  [
    PG_KEYS_REFUSED,
    'The backup storage refused the keys that Flui has for it. Nothing in it was changed: check them, then restore again.',
  ],
  [PG_NO_ANSWER, STORAGE_UNREAD],
  [
    /CryptoError|cipher/i,
    'The key of this encrypted backup could not open it.',
  ],
  [
    /unable to find backup set with stop time less than/,
    'The backup storage has no copy from before the moment you chose. Choose a later one.',
  ],
  [
    /backup set \S+ is not valid/,
    'The copy you chose is no longer there. Choose another one.',
  ],
  [
    /FileMissingError|no backup set|no prior backup/i,
    'The copy could not be found in the backup storage.',
  ],
  [
    /checksum|FormatError|unexpected eof|zlib|lz4|zst/i,
    'The copy could not be opened: it may be damaged.',
  ],
];

const PG_ERROR = /ERROR: \[\d+\]:/;

/** Why a restore broke off, in words of our own: its log names files and places. */
export function restoreFailureFrom(logs: string): string | null {
  if (!PG_ERROR.test(logs)) return null;
  return PG_SAID.find(([said]) => said.test(logs))?.[1] ?? NOT_LAID_DOWN;
}

/** Only of the step that lays the files down: a later error leaves them there. */
export function pgRefusalFrom(logs: string): RestoreRefusal | 'laid' | null {
  if (/restore command end: completed successfully/.test(logs)) return 'laid';
  if (!/restore command end: aborted with exception/.test(logs)) return null;
  const said = restoreFailureFrom(logs) ?? NOT_LAID_DOWN;
  return { said, ...(said === STORAGE_UNREAD ? { unread: true } : {}) };
}

export function withArchivedEdge(
  info: PgBackupInfo,
  execOutput: string,
): PgBackupInfo {
  const epoch = Number(
    new RegExp(String.raw`${LAST_ARCHIVED_MARKER}(\d+)`).exec(execOutput)?.[1],
  );
  if (!info.backupCount || !Number.isFinite(epoch) || epoch <= 0) return info;
  const archived = new Date(epoch * 1000);
  const newest = info.newestRecoverable
    ? new Date(info.newestRecoverable)
    : null;
  return newest && newest >= archived
    ? info
    : { ...info, newestRecoverable: archived.toISOString() };
}
