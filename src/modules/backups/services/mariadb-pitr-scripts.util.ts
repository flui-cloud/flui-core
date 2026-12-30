import {
  ArtifactCompression,
  SHIPPER_ZSTD_LEVEL,
  ZSTD_SUFFIX,
} from './db-compression.util';
import { RESTORE_POINT_MARKER } from '../utils/restore-point.util';
import {
  SHIPPER_CONFIG_KEY,
  SHIPPER_CONFIG_PATH,
  SHIPPER_FEATURES_PATH,
} from './mariadb-pitr.util';
import { cryptSetupScript } from '../utils/rclone-crypt.util';

/** An older companion has nothing to ask it with, and goes on as it did. */
export const serverTlsScript = (host: string, port: number): string =>
  `if command -v flui-server-tls >/dev/null 2>&1; then flui-server-tls ${host} ${port}; fi`;

export interface ShippingState {
  destinationId: string;
  generation?: string;
  encrypted: boolean;
  compressed: boolean;
  lastBaseEncrypted?: boolean;
  lastBaseCompression?: ArtifactCompression;
}

export interface RepositoryEntry {
  at: string;
  path: string;
  size?: number;
}

export interface ServerLog {
  name: string;
  size: number;
  /** In seconds; also when the one before it was closed. */
  createdAt: number;
}

export interface RepositoryListing {
  bases: RepositoryEntry[];
  logs: RepositoryEntry[];
}

/** How far the repository's newest binary log may trail the server's before a run stops trusting the stream. */
const SHIPPED_EDGE_TOLERANCE = 2;

export const NO_SHIPPER_FOR_BASE =
  'This MariaDB has no backup shipper alongside it, so it cannot take a ' +
  'base backup. Its binary logs are still being written and are still ' +
  'being retained, so nothing has been lost yet — but nothing is ' +
  'carrying them off the cluster either.';

export const NO_SHIPPER_FOR_POLICY =
  'This MariaDB has no backup shipper alongside it, so nothing would ' +
  'carry its binary logs off the cluster. MariaDB cannot hand a ' +
  'finished log to a command of its own the way Postgres does, so the ' +
  'shipper is not optional: enabling a policy without one would record ' +
  'protection that does not exist, and stop the database purging its ' +
  'own logs while nothing collected them. A database gets its shipper ' +
  'when it is installed from a catalog that provides one.';

export const DATABASE_NOT_RUNNING =
  'This database is not running, so continuous backup cannot be set ' +
  'up on it. Start it and try again.';

export const DATABASE_NOT_ANSWERING =
  'This database did not answer, so continuous backup was not set up and ' +
  'nothing was changed. Try again in a moment.';

export const LOG_BIN_OFF =
  'This MariaDB was created before Flui enabled binary logging, and ' +
  '`log_bin` cannot be turned on while the server runs. Redeploy the ' +
  'application to pick up the current configuration — it restarts the ' +
  'database — and then enable continuous backup.';

export const SHIPPER_CONFIG_LATE =
  'The backup destination has not reached the shipper yet. Kubernetes ' +
  'delivers a mounted secret on its sync loop, usually within a ' +
  'minute; nothing is wrong with the database, and the next ' +
  'scheduled run will take the first base backup.';

export const BASE_INCOMPLETE =
  'The base backup did not complete, so no restore point was created. ' +
  "Check the shipper container's logs.";

export const TOOLING_SCRIPT =
  'for t in mariadb-backup mariadb-binlog mariadb; do ' +
  'command -v "$t" >/dev/null 2>&1 || { echo "MISSING:$t"; exit 0; }; ' +
  'done; echo OK';

export function missingToolMessage(tools: string): string | null {
  const missing = /MISSING:(\S+)/.exec(tools);
  if (!missing) return null;
  return (
    `This database cannot do continuous backup: its image does not ship ` +
    `${missing[1]}. Continuous backup needs a MariaDB installed from the ` +
    'Flui catalog. For a database running from another image, take ' +
    'backups of its volume instead.'
  );
}

/** The server's own default: ten days. */
const SERVER_EXPIRY_SECONDS = 864_000;

/**
 * Three settings, all dynamic, all reversed by {@link releaseServerScript}:
 *
 * `binlog_format = ROW` because statement replay can diverge on
 * non-deterministic statements, and that failure looks like a successful
 * restore holding subtly wrong data.
 *
 * `sync_binlog = 1` because the default lets a host crash lose committed
 * transactions from the binary log that InnoDB has already kept — the
 * recovery window would then be missing writes the database itself still has.
 *
 * `binlog_expire_logs_seconds = 0` because the server's own ten-day purge
 * knows nothing about what has been shipped. With it at zero the disk fills
 * if shipping stalls, which is loud; with it left alone the recovery window
 * silently develops a hole that is discovered during a restore. When nothing
 * can ever copy the logs there is no window to protect and only a disk to fill,
 * so `keepLogs: false` hands the purge back to the server.
 *
 * `max_binlog_total_size` removes logs by size with the same blindness, so it
 * is lifted together; MariaDB before 11.4 does not have it.
 *
 * None of this survives a restart: the limits are lifted in the configuration
 * file too, see `held-logs.util.ts`.
 */
export function prepareServerScript(
  client: string,
  { keepLogs, limit }: { keepLogs: boolean; limit?: string | null },
): string {
  return [
    'set -e',
    `${client} -e "SET GLOBAL binlog_format = 'ROW'"`,
    `${client} -e "SET GLOBAL sync_binlog = 1"`,
    `${client} -e "SET GLOBAL binlog_expire_logs_seconds = ${keepLogs ? 0 : SERVER_EXPIRY_SECONDS}"`,
    keepLogs
      ? `${client} -e "SET GLOBAL max_binlog_total_size = 0" 2>/dev/null || true`
      : ownLogLimitScript(client, limit),
    `${client} -e "FLUSH BINARY LOGS"`,
  ].join('\n');
}

/** Back to the limit its configuration has without a backup; the file it was started with may say none. */
function ownLogLimitScript(client: string, limit?: string | null): string {
  return [
    limit
      ? `LIMIT=${limit}`
      : `LIMIT=$(my_print_defaults mariadb 2>/dev/null | sed -n 's/^--max[-_]binlog[-_]total[-_]size=//p' | tail -1)`,
    `case "$LIMIT" in *[Kk]) LIMIT=$((\${LIMIT%?} * 1024));; *[Mm]) LIMIT=$((\${LIMIT%?} * 1048576));; *[Gg]) LIMIT=$((\${LIMIT%?} * 1073741824));; esac`,
    `${client} -e "SET GLOBAL max_binlog_total_size = \${LIMIT:-0}" 2>/dev/null || true`,
  ].join('\n');
}

export function releaseServerScript(
  client: string,
  limit?: string | null,
): string {
  return [
    ownLogLimitScript(client, limit),
    `${client} -e "SET GLOBAL binlog_expire_logs_seconds = ${SERVER_EXPIRY_SECONDS}" || true`,
    `${client} -e "SET GLOBAL sync_binlog = 0" || true`,
  ].join('\n');
}

/**
 * The shipper's destination, credentials included, as one file.
 *
 * The whole destination travels in the Secret rather than in the pod spec:
 * `ship.sh` sources the file, so the exported rclone settings reach the
 * child process, and no object-storage credential ever appears in a manifest
 * or in the application's own environment.
 *
 * `FLUI_CONFIG_COMPLETE` is written last and checked by the reader. kubelet
 * swaps the whole directory atomically, so a half-written file should be
 * impossible — which is exactly why the sentinel is cheap to keep and would
 * have been expensive to assume.
 */
export function shipperSecretManifest(args: {
  name: string;
  namespace: string;
  appId: string;
  config: string;
}): string {
  return [
    'apiVersion: v1',
    'kind: Secret',
    'metadata:',
    `  name: ${args.name}`,
    `  namespace: ${args.namespace}`,
    '  labels:',
    // Labelled so the application's teardown sweep takes it with the rest.
    `    flui-app-id: ${args.appId}`,
    '  annotations: {}',
    'type: Opaque',
    'data:',
    `  ${SHIPPER_CONFIG_KEY}: ${Buffer.from(args.config, 'utf-8').toString('base64')}`,
    '',
  ].join('\n');
}

export const SHIPPER_CONFIG_PROBE_SCRIPT =
  `if test -r ${SHIPPER_CONFIG_PATH}; then ` +
  `grep -q '^export FLUI_ENCRYPTION=' ${SHIPPER_CONFIG_PATH} && echo FLUI_CONFIG_CRYPT || echo FLUI_CONFIG_PLAIN; ` +
  `grep -q '^export FLUI_COMPRESSION=' ${SHIPPER_CONFIG_PATH} && echo FLUI_CONFIG_ZSTD || echo FLUI_CONFIG_RAW; ` +
  'else echo FLUI_CONFIG_ABSENT; fi';

export function shipperConfigMatches(
  seen: string,
  state: ShippingState | undefined,
): boolean {
  const cipher = state?.encrypted ? 'FLUI_CONFIG_CRYPT' : 'FLUI_CONFIG_PLAIN';
  return (
    seen.includes(cipher) &&
    seen.includes('FLUI_CONFIG_ZSTD') === !!state?.compressed
  );
}

export const SHIPPER_FEATURES_SCRIPT = `cat ${SHIPPER_FEATURES_PATH} 2>/dev/null; echo FLUI_FEATURES_READ`;

export function parseShipperFeatures(out: string): Set<string> | null {
  if (!out.includes('FLUI_FEATURES_READ')) return null;
  return new Set(
    out
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
  );
}

export function baseLabel(now: Date): string {
  return `base-${now.toISOString().replace(/[:.]/g, '').slice(0, 15)}`;
}

export const CLOCKS_APART_MS = 20 * 60_000;

/** To the minute, as its label says it. */
export function baseBegan(label: string): Date | null {
  const m = /^base-(\d{4}-\d{2}-\d{2}T\d{2})(\d{2})$/.exec(label);
  return m ? new Date(`${m[1]}:${m[2]}:00Z`) : null;
}

/**
 * Run in the shipper container rather than the database's own, and that is
 * the point: the official MariaDB image has no way to talk to S3 — no rclone,
 * no curl, not even wget — so a base backup taken there would have to land on
 * the data volume first, doubling the space the database needs at the exact
 * moment it is being protected. The shipper mounts the same volume and has
 * both tools, so the backup never touches disk twice.
 *
 * The position it ends at is captured with it. Without that, the binary logs
 * are a pile of files with no declared point to start replaying from.
 */
export function baseBackupScript(
  label: string,
  host: string,
  port: number,
): string {
  return [
    'set -euo pipefail',
    '. /etc/flui/shipper/config',
    cryptSetupScript(),
    serverTlsScript(host, port),
    `LABEL="${label}"`,
    // Both halves live under one per-application prefix, so a single
    // `objectKeyPrefix` on the artifact location covers the base and the
    // logs that bring it forward — and deleting one deletes the pair.
    'DEST="$FLUI_S3_REMOTE/base/$LABEL"',
    // Compressed only by an image that says it can, and only when the
    // configuration asks: the base reports what it actually did.
    'COMP=none',
    'if [ "${FLUI_COMPRESSION:-}" = "zstd" ] && command -v zstd >/dev/null 2>&1; then COMP=zstd; fi',
    // `--stream` writes to stdout, so nothing lands on the data volume.
    'BACKUP_CMD="mariadb-backup --backup --stream=mbstream ' +
      `--host=${host} --port=${port} ` +
      '--user=root"',
    'if [ "$COMP" = "zstd" ]; then',
    `  $BACKUP_CMD --password="$MARIADB_ROOT_PASSWORD" 2>/tmp/backup.log | zstd -q -${SHIPPER_ZSTD_LEVEL} -T2 -c | rclone rcat "$DEST/base.mbstream${ZSTD_SUFFIX}" --s3-no-check-bucket --contimeout 10s`,
    'else',
    '  $BACKUP_CMD --password="$MARIADB_ROOT_PASSWORD" 2>/tmp/backup.log | rclone rcat "$DEST/base.mbstream" --s3-no-check-bucket --contimeout 10s',
    'fi',
    // The position the logs have to be replayed from. It travels INSIDE
    // the base as `mariadb_backup_binlog_info`, which is what a restore
    // reads — a sibling object could drift from the base it describes.
    // This copy exists only so the shipper can learn its purge floor
    // without pulling a multi-gigabyte stream to read three fields, and it
    // is written in the same tab-separated format as the in-base file so
    // there is one format to parse and not two.
    'POS=$(grep -oE "filename .([^\x27]+)., position .([0-9]+)., GTID of the last change .([^\x27]*)." /tmp/backup.log | tail -1)',
    'FILE=$(echo "$POS" | sed -E "s/.*filename \x27([^\x27]+)\x27.*/\\1/")',
    'POSN=$(echo "$POS" | sed -E "s/.*position \x27([0-9]+)\x27.*/\\1/")',
    'GTID=$(echo "$POS" | sed -E "s/.*change \x27([^\x27]*)\x27.*/\\1/")',
    String.raw`printf "%s\t%s\t%s\n" "$FILE" "$POSN" "$GTID" | rclone rcat "$DEST/binlog_info" --s3-no-check-bucket --contimeout 10s`,
    'echo "FLUI_BASE_OK=$LABEL POS=$FILE:$POSN CIPHER=${FLUI_ENCRYPTION:-none} COMPRESSION=$COMP LOGS=$COMP"',
  ].join('\n');
}

export function markRestorePointScript(client: string): string {
  return [
    'set -e',
    `AT="$(${client} -e "SELECT FLOOR(UNIX_TIMESTAMP(NOW(3)) * 1000)")"`,
    `POS="$(${client} -e "SHOW MASTER STATUS" | awk 'NR==1{print $1":"$2}')"`,
    `${client} -e "FLUSH BINARY LOGS"`,
    `echo "${RESTORE_POINT_MARKER}$AT $POS"`,
  ].join('\n');
}

export function shippedEdgeScript(host: string, port: number): string {
  return [
    '. /etc/flui/shipper/config 2>/dev/null || exit 0',
    cryptSetupScript({ onFailure: 'exit 0' }),
    serverTlsScript(host, port),
    `echo "SERVER=$(mariadb -h ${host} -P ${port} -uroot -p"$MARIADB_ROOT_PASSWORD" -N -B -e 'SHOW BINARY LOGS' 2>/dev/null | tail -1 | awk '{print $1}')"`,
    String.raw`echo "SHIPPED=$(rclone lsf "$FLUI_S3_REMOTE/binlog/" 2>/dev/null | grep -E '^binlog\.[0-9]+(\.zst)?$' | sed -E 's/\.zst$//' | sort | tail -1)"`,
  ].join('\n');
}

export function shippedEdgeWithinTolerance(out: string): boolean {
  const num = (name?: string) => Number(/\.(\d+)$/.exec(name ?? '')?.[1]);
  const server = num(/SERVER=(\S+)/.exec(out)?.[1]);
  const shipped = num(/SHIPPED=(\S+)/.exec(out)?.[1]);
  if (!Number.isFinite(server) || !Number.isFinite(shipped)) return false;
  return shipped >= server - SHIPPED_EDGE_TOLERANCE;
}

export const LISTING_FAILED = 'FLUI_LISTING_FAILED';

/** rclone's own code for a folder that is not there: nothing was written yet. */
const NO_SUCH_FOLDER = 3;

/** Storage that does not answer is said within a couple of minutes, not after rclone's own retries. */
const SOON = '--contimeout 10s --timeout 30s --low-level-retries 3';

export function listRepositoryScript(): string {
  const list = (into: string, format: string, args: string) => [
    `${into}="$(rclone lsf ${SOON} --format ${format} ${args} 2>/dev/null)"`,
    `CODE=$?; if [ $CODE -ne 0 ] && [ $CODE -ne ${NO_SUCH_FOLDER} ]; then echo ${LISTING_FAILED}; exit 0; fi`,
  ];
  return [
    'export TZ=UTC',
    '. /etc/flui/shipper/config 2>/dev/null || exit 0',
    cryptSetupScript({ onFailure: 'exit 0' }),
    // Times, not names. The window a person is shown has to be made of
    // moments: a base label truncated to a column width reads like a date
    // and is not one, and `Date.parse` on it yields NaN, so every check
    // written against the window silently stops being a check.
    ...list('COPIES', 'tp', '-R "$FLUI_S3_REMOTE/base/"'),
    ...list('CHANGES', 'tps', '"$FLUI_S3_REMOTE/binlog/"'),
    String.raw`echo "BASES=$(printf '%s\n' "$COPIES" | grep "/binlog_info$" | sort | tr "\n" " ")"`,
    String.raw`echo "LOGS=$(printf '%s\n' "$CHANGES" | sort -t";" -k2 | tr "\n" " ")"`,
  ].join('\n');
}

/** Each entry is `YYYY-MM-DD HH:MM:SS;path`, a log with its size after it. */
function parseListingLine(line: string | undefined): RepositoryEntry[] {
  return (line ?? '')
    .trim()
    .split(/\s(?=\d{4}-)/)
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => {
      const [when, ...rest] = e.split(';');
      const [, path, size] = /^(.*?)(?:;(\d+))?$/.exec(rest.join(';')) ?? [];
      return { at: when, path, ...(size ? { size: Number(size) } : {}) };
    });
}

export function parseRepositoryListing(out: string): RepositoryListing {
  return {
    bases: parseListingLine(/BASES=(.*)/.exec(out)?.[1]),
    logs: parseListingLine(/LOGS=(.*)/.exec(out)?.[1]),
  };
}

export function utcIso(when: string | undefined): string | null {
  return when ? `${when.trim().replace(' ', 'T')}Z` : null;
}

/** Every log the server still has, with what its first event says of when it was started. */
export function serverLogsScript(client: string): string {
  return [
    `LOGS="$(${client} -e 'SELECT @@log_bin_basename' 2>/dev/null | tail -1)"`,
    '[ -n "$LOGS" ] || exit 0',
    String.raw`ls "$LOGS".* 2>/dev/null | grep -E '\.[0-9]+$' | while read -r f; do`,
    `  echo "$(basename "$f") $(stat -c %s "$f") $(od -An -tu4 -j4 -N4 "$f" | tr -d ' ')"`,
    'done',
  ].join('\n');
}

export function parseServerLogs(out: string): ServerLog[] | null {
  const logs = [...out.matchAll(/^(\S+\.\d+) (\d+) (\d+)$/gm)].map(
    ([, name, size, createdAt]) => ({
      name,
      size: Number(size),
      createdAt: Number(createdAt),
    }),
  );
  return logs.length ? logs : null;
}

const numberOf = (name: string): number =>
  Number(/\.(\d+)(?:\.zst)?$/.exec(name)?.[1]);

/**
 * Up to when nothing is missing. A log says when it was saved, not when it was
 * written: after the storage did not answer for a while, the first ones to
 * arrive look as recent as the ones that are still to come.
 */
function savedUpTo(
  logs: RepositoryEntry[],
  server: ServerLog[] | null,
): string | null {
  const newest = utcIso(logs.at(-1)?.at);
  if (!newest || !server) return newest;
  const first = logs.reduce(
    (least, l) => Math.min(least, numberOf(l.path)),
    Infinity,
  );
  const copies = new Map<number, RepositoryEntry[]>();
  for (const log of logs) {
    const n = numberOf(log.path);
    copies.set(n, [...(copies.get(n) ?? []), log]);
  }
  const whole = ({ name, size }: ServerLog) =>
    (copies.get(numberOf(name)) ?? []).some(
      (c) => c.path.endsWith('.zst') || c.size === undefined || c.size >= size,
    );
  const missing = [...server]
    .sort((a, b) => numberOf(a.name) - numberOf(b.name))
    .find((log) => numberOf(log.name) >= first && !whole(log));
  if (!missing) return newest;
  const part = copies.get(numberOf(missing.name))?.[0];
  const until = part
    ? utcIso(part.at)
    : new Date(missing.createdAt * 1000).toISOString().replace('.000Z', 'Z');
  return until < newest ? until : newest;
}

export function repositoryWindow(
  { bases, logs }: RepositoryListing,
  server: ServerLog[] | null = null,
): {
  latestLabel: string | null;
  oldestRecoverable: string | null;
  newestRecoverable: string | null;
  backupCount: number;
} {
  return {
    backupCount: bases.length,
    latestLabel: bases.at(-1)?.path.replace(/\/binlog_info$/, '') ?? null,
    // A base with no logs after it is a single point, not a window; a log
    // with no base before it cannot be replayed onto anything.
    oldestRecoverable: bases.length && logs.length ? utcIso(bases[0].at) : null,
    newestRecoverable: bases.length ? savedUpTo(logs, server) : null,
  };
}

/** When the next base is due, or null when it is due now. */
export function nextBaseDue(
  lastBaseAt: string,
  everyDays: number,
  now: number,
): Date | null {
  const dueAt = new Date(
    Date.parse(lastBaseAt) + Math.max(1, everyDays) * 86_400_000,
  );
  if (!Number.isFinite(dueAt.getTime()) || now >= dueAt.getTime()) {
    return null;
  }
  return dueAt;
}
