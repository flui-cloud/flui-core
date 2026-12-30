import {
  Fetch,
  LOAD_ENDS,
  MARIADB_FETCHES,
  MARIADB_ONLY_SQL,
  NO_SANDBOX_LINE,
  PipeRead,
  pipeRead,
  readingPipes,
} from '../../../backups/services/logical-load.util';
import { whyUnread } from '../../../backups/services/logical-dump-load.util';
import { refusalFrom } from '../../../backups/services/mariadb-restore-refusal.util';
import type { DumpFamily } from '../../../backups/services/logical-dump.util';
import {
  CopyJob,
  FREE_OF_SETTINGS,
  OF_ITS_OWN,
  OPERATOR_USER,
  copyEnv,
  copyFiles,
  rolesTaken,
  settled,
  whyNotCopied,
  whyRefused,
} from '../real/copy-scripts.core';
import { COPIED_DEFINERS } from '../real/copied-definers.core';
import { COPIED_ROLES } from '../real/copied-roles.core';
import { FILES, StepFiles } from '../step-scripts.core';

/** Goes with the job: the data of a backup is on no volume that outlives it. */
export const SCRATCH = '/scratch';

export const REFUSE = 'refuse() { echo "FLUI_COPY_REFUSED=$1"; exit 4; }';
const LOCAL_PORT = 3399;

const PSQL_FLAGS = '-X -q -tA -v ON_ERROR_STOP=1 -v VERBOSITY=terse';

const waitFor = (ask: string) => [
  'REACHED=""',
  `for _ in $(seq 1 30); do if ${ask} > /dev/null 2>&1; then REACHED=yes; break; fi; sleep 2; done`,
  'if [ -z "$REACHED" ]; then refuse unreachable; fi',
];

const ROOM =
  'if [ -n "$FLUI_BYTES" ] && [ "$FLUI_BYTES" -gt "$FLUI_MOST_BYTES" ]; then refuse room; fi';

/**
 * A volume may be no more than a folder on the disk of its server, which
 * nothing keeps from growing. A backup that does not say how much it holds is
 * measured as it comes in, and stopped before it takes what others there need.
 */
const stopsWhenFull = (size: string, atLast = ':'): string[] => [
  'LOADER=$(mktemp)',
  `is_full() { SIZE=$(${size}) && [ "$SIZE" -gt "$FLUI_MOST_BYTES" ]; }`,
  'grown() {',
  '  while sleep 1; do',
  '    if is_full; then',
  '      echo "FLUI_COPY_REFUSED=room"',
  '      : > "$LOADER.full"',
  // One of them by now, or one for each owner.
  '      kill -KILL $(cat "$LOADER") 2> /dev/null || true',
  '      return',
  '    fi',
  '  done',
  '}',
  'if [ -z "$FLUI_BYTES" ]; then',
  `  if ! ${size} > /dev/null; then refuse unmeasured; fi`,
  '  grown &',
  '  GROWN=$!',
  `  trap 'kill "$GROWN" 2> /dev/null || true; ${LOAD_ENDS}; ${atLast}' EXIT`,
  'fi',
];
/** One that came in faster than anybody looked. */
const AT_THE_END = 'if [ -z "$FLUI_BYTES" ] && is_full; then refuse room; fi';
/** So that it can be stopped by its number, with what it reads from. */
const asLoader = (command: string): string =>
  `{ echo "$BASHPID" > "$LOADER"; exec ${command}; }`;
const VERSION =
  'if [ -n "$FLUI_FROM_MAJOR" ] && [ "$TO_MAJOR" -lt "$FLUI_FROM_MAJOR" ]; then refuse "version $FLUI_FROM_MAJOR $TO_MAJOR"; fi';

/** The contents are read first: what must not go in, or cannot, is refused before anything does. */
const postgresFetches = (hasDescription: boolean): Fetch[] => [
  { from: 'FLUI_REMOTE', start: true },
  ...(hasDescription ? [{ from: 'FLUI_REMOTE_DATABASE' as const }] : []),
  { from: 'FLUI_REMOTE' },
];

/** What the database it goes into has to have before it does. */
const describedIn = ({ pipe, whole }: PipeRead, { ha }: CopyJob): string[] => [
  'if [ "$FLUI_FROM_DB" != "$FLUI_FROM_DECLARED" ]; then',
  '  if [ "$FLUI_FROM_DB" != "${FLUI_OWN_DATABASE:-}" ] || [ "$FLUI_FROM_USER" != "$FLUI_TO_USER" ]; then refuse "database $FLUI_FROM_DB"; fi',
  'fi',
  `DESCRIPTION=$(cat ${pipe})`,
  whole,
  'if [ "$FLUI_FROM_DB" != "$FLUI_FROM_DECLARED" ]; then',
  '  if ! without_passwords; then refuse passwords; fi',
  '  INTO="$FLUI_FROM_DB"',
  ...OF_ITS_OWN,
  'elif [ "$MAY_ALL" != on ]; then ROLES=lost',
  'else',
  ...rolesTaken(`take_roles "$FLUI_FROM_USER"${ha ? ` ${OPERATOR_USER}` : ''}`),
  'fi',
];

const postgresDumpIn = (job: CopyJob, hasDescription: boolean) => [
  `export PGPASSWORD="$(cat ${FILES}/to.password)" PGCONNECT_TIMEOUT=10 PGAPPNAME=flui-copy`,
  `export PGOPTIONS="${FREE_OF_SETTINGS}"`,
  'AS="$FLUI_TO_USER"',
  `tell() { still_alone || return 1; PGAPPNAME="\${ALONE:-flui-copy}" PGDATABASE="$1" psql -h "$FLUI_TO_HOST" -p "$FLUI_TO_PORT" -U "$AS" ${PSQL_FLAGS} "\${@:2}"; }`,
  ...waitFor('reach "$FLUI_FROM_USER"'),
  `trap '${LOAD_ENDS}; named_at_last' EXIT`,
  'named_again',
  // What the server writes down of what failed is collected, and has a row in it.
  `MAY_ALL=$(tell "$FLUI_TO_DB" -c "SELECT current_setting('is_superuser')")`,
  'if [ "$MAY_ALL" = on ]; then PGOPTIONS="$PGOPTIONS -c log_min_messages=panic -c log_min_error_statement=panic"; fi',
  ROOM,
  `TO_MAJOR=$(tell "$FLUI_TO_DB" -c "SELECT current_setting('server_version_num')::int / 10000")`,
  VERSION,
  `LIST=$(pg_restore -l < ${pipeRead(1).pipe}) || { ${pipeRead(1).broke}; refuse damaged; }`,
  pipeRead(2).comes,
  String.raw`if printf '%s\n' "$LIST" | grep -qE '^[0-9]+; [0-9]+ [0-9]+ USER MAPPING '; then refuse logins; fi`,
  String.raw`NEEDS=$(printf '%s\n' "$LIST" | sed -nE 's/^[0-9]+; [0-9]+ [0-9]+ EXTENSION - ([^ ]+).*/\1/p' | sed "s/.*/'&'/" | paste -sd, -)`,
  `MISSING=$(tell "$FLUI_TO_DB" -c "SELECT string_agg(x, ', ') FROM unnest(ARRAY[$NEEDS]::text[]) x WHERE x NOT IN (SELECT name FROM pg_available_extensions)")`,
  'if [ -n "$MISSING" ]; then refuse "extension $MISSING"; fi',
  'INTO="$FLUI_TO_DB"',
  'KEEP="--no-owner --no-acl"; ROLES=""',
  ...(hasDescription
    ? describedIn(pipeRead(2), job)
    : [
        'if [ "$FLUI_FROM_DB" != "$FLUI_FROM_DECLARED" ]; then refuse "database $FLUI_FROM_DB"; fi',
        'if [ "$MAY_ALL" = on ] && ! goes_by "$FLUI_FROM_USER"; then refuse "roles make"; fi',
      ]),
  String.raw`NAME=$(printf '%s' "$INTO" | sed "s/[\\\\']/\\\\&/g")`,
  ...stopsWhenFull(
    'tell "$INTO" -c "SELECT pg_database_size(current_database())" 2> /dev/null',
    'named_at_last',
  ),
  `if [ "$ROLES" = taken ]; then { load_there || { ${pipeRead(hasDescription ? 3 : 2).broke}; say_why_not; exit 1; }; cat > /dev/null; } < ${pipeRead(hasDescription ? 3 : 2).pipe}; else`,
  `{ (${asLoader(`pg_restore -h "$FLUI_TO_HOST" -p "$FLUI_TO_PORT" -U "$AS" -d "dbname='$NAME'" --clean --if-exists --single-transaction --exit-on-error --no-publications --no-subscriptions $KEEP`)}) || { ${pipeRead(hasDescription ? 3 : 2).broke}; exit 1; }; cat > /dev/null; } < ${pipeRead(hasDescription ? 3 : 2).pipe}`,
  'fi',
  AT_THE_END,
  pipeRead(hasDescription ? 3 : 2).whole,
  ...settled(job),
];

/** Read to its end before a line of it is run, and who its things run as before it goes in. */
const mariadbFetches = (hasDescription: boolean): Fetch[] => {
  const [checked, run] = MARIADB_FETCHES;
  return hasDescription
    ? [checked, { from: 'FLUI_REMOTE_DATABASE' }, run]
    : MARIADB_FETCHES;
};

const mariadbDumpIn = (hasDescription: boolean) => [
  'CLIENT=$(command -v mariadb || command -v mysql)',
  `export MYSQL_PWD="$(cat ${FILES}/to.password)"`,
  'tell() { "$CLIENT" -h "$FLUI_TO_HOST" -P "$FLUI_TO_PORT" -u "$FLUI_TO_USER" -N -B "$@" "$FLUI_TO_DB"; }',
  ...waitFor('tell -e "SELECT 1"'),
  ROOM,
  `TO_MAJOR=$(tell -e "SELECT SUBSTRING_INDEX(VERSION(), '.', 1)")`,
  VERSION,
  // MariaDB commits as it goes: half a dump would leave half a database.
  String.raw`ENDS=$(gunzip < ${pipeRead(1).pipe} | tail -c 400 | tr -d "\000") || { ${pipeRead(1).whole}; refuse damaged; }`,
  pipeRead(1).whole,
  'case "$ENDS" in *"-- Dump completed"*) ;; *) refuse damaged ;; esac',
  'RIGHTS=""',
  ...(hasDescription
    ? [`RIGHTS=$(cat ${pipeRead(2).pipe})`, pipeRead(2).whole]
    : []),
  'take_definers "$FLUI_FROM_USER"',
  ...stopsWhenFull(
    // What the tables say of themselves stands still for as long as they are being filled.
    `tell -e "SELECT CAST(COALESCE(SUM(file_size), 0) AS UNSIGNED) FROM information_schema.innodb_sys_tablespaces WHERE name NOT LIKE 'mysql/%' AND name NOT LIKE 'sys/%' AND name NOT LIKE 'innodb%'" 2> /dev/null`,
  ),
  `{ gunzip | ${NO_SANDBOX_LINE} | renamed | ${asLoader(`"$CLIENT" ${MARIADB_ONLY_SQL} -h "$FLUI_TO_HOST" -P "$FLUI_TO_PORT" -u "$FLUI_TO_USER" -N -B "$FLUI_TO_DB"`)} || { ${pipeRead(hasDescription ? 3 : 2).broke}; exit 1; }; cat > /dev/null; } < ${pipeRead(hasDescription ? 3 : 2).pipe}`,
  AT_THE_END,
  pipeRead(hasDescription ? 3 : 2).whole,
  'settle_definers',
];

/** What a dump says of itself, for the checks made before it is read. */
export interface DumpFacts {
  user: string;
  /** The database the installation declares, and the one the dump holds. */
  declared: string;
  database: string;
  /** Null when it was not written down: 0 would pass for a size. */
  bytes: number | null;
  major: string | null;
  /** What recreates its roles, or who its things run as, is beside it. */
  hasDescription?: boolean;
}

/** What `dumpFiles` reads, in its order. */
export const dumpFetches = (family: DumpFamily, from: DumpFacts): Fetch[] =>
  family.name === 'postgres'
    ? postgresFetches(!!from.hasDescription)
    : mariadbFetches(!!from.hasDescription);

export function dumpFiles(
  family: DumpFamily,
  job: CopyJob,
  from: DumpFacts,
): StepFiles {
  const files = copyFiles(family, job);
  const lines =
    family.name === 'postgres'
      ? postgresDumpIn(job, !!from.hasDescription)
      : mariadbDumpIn(!!from.hasDescription);
  return {
    ...files,
    copy: [
      'set -euo pipefail',
      REFUSE,
      readingPipes('refuse unread'),
      family.name === 'postgres' ? COPIED_ROLES : COPIED_DEFINERS,
      ...lines,
      'echo FLUI_COPY_DONE=yes',
    ].join('\n'),
  };
}

export const dumpEnv = (
  job: CopyJob,
  from: DumpFacts,
): Record<string, string> => ({
  ...copyEnv(job, { host: '', port: 0 }),
  FLUI_BYTES: from.bytes === null ? '' : String(Math.round(from.bytes)),
  FLUI_FROM_MAJOR: from.major ?? '',
  FLUI_FROM_USER: from.user,
  FLUI_FROM_DB: from.database,
  FLUI_FROM_DECLARED: from.declared,
});

const DATA = { postgres: `${SCRATCH}/pgdata`, mariadb: `${SCRATCH}/mysql` };

const FREE = `df -Pk ${SCRATCH} | awk 'NR == 2 { print $4 }'`;
/** What the original and everything else on its server keep: a node short of disk stops what runs on it. */
export const KEEP = `KEEP=$(df -Pk ${SCRATCH} | awk 'NR == 2 { k = $2 / 10; l = $2 / 4; if (l > 2097152) l = 2097152; print int(k > l ? k : l) }')`;
export const LITTLE_ROOM = `[ "$(${FREE})" -lt "$KEEP" ]`;
export const WATCH = [
  "trap 'echo FLUI_COPY_REFUSED=scratch; exit 4' USR1",
  `( while sleep 2 && kill -0 $$ 2> /dev/null; do if ${LITTLE_ROOM}; then kill -USR1 $$; exit; fi; done ) &`,
];

/**
 * What lays the files of a base down, on the disk of the server the original
 * runs on: asked first whether they fit, and stopped before they fill it.
 */
export const layDown = (command: string): string[] => [
  '/bin/sh',
  '-c',
  [
    KEEP,
    `ROOM=$(( $(${FREE}) - KEEP ))`,
    'if [ "$ROOM" -lt "$FLUI_SCRATCH_KB" ]; then echo "FLUI_COPY_REFUSED=disk $FLUI_SCRATCH_KB $ROOM"; exit 4; fi',
    ...WATCH,
    `${command} &`,
    'wait $!',
    'ended=$?',
    `if [ "$ended" -ne 0 ] && ${LITTLE_ROOM}; then echo FLUI_COPY_REFUSED=scratch; fi`,
    'exit "$ended"',
  ].join('\n'),
];

/** Only this pod can reach it, and what it says goes to a file: it may quote the data. */
const POSTGRES_HERE = [
  `chown postgres:postgres ${SCRATCH}`,
  String.raw`printf 'local all all trust\n' > ${SCRATCH}/hba.conf`,
  `chown postgres:postgres ${SCRATCH}/hba.conf`,
  `gosu postgres postgres -D "$PGDATA" -c listen_addresses= -c unix_socket_directories=${SCRATCH} -c hba_file=${SCRATCH}/hba.conf -c archive_mode=off -c ssl=off -c logging_collector=off -c max_logical_replication_workers=0 > ${SCRATCH}/server.log 2>&1 &`,
  'SERVER=$!',
  `until [ "$(psql -h ${SCRATCH} -U "$POSTGRES_USER" -d postgres -X -tAc 'SELECT NOT pg_is_in_recovery()' 2> /dev/null)" = t ]; do`,
  '  if ! kill -0 "$SERVER" 2> /dev/null; then',
  `    if grep -q 'recovery ended before configured recovery target' ${SCRATCH}/server.log; then refuse moment; fi`,
  `    if ${LITTLE_ROOM}; then refuse scratch; fi`,
  '    refuse damaged',
  '  fi',
  '  sleep 1',
  'done',
];

const MARIADB_HERE = [
  `mariadbd --user=mysql --datadir=${DATA.mariadb} --socket=${SCRATCH}/server.sock --bind-address=127.0.0.1 --port=${LOCAL_PORT} --skip-log-bin --skip-slave-start --innodb-buffer-pool-size=128M > ${SCRATCH}/server.log 2>&1 &`,
  'SERVER=$!',
  `until MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb -h 127.0.0.1 -P ${LOCAL_PORT} -uroot -e 'SELECT 1' > /dev/null 2>&1; do`,
  '  if ! kill -0 "$SERVER" 2> /dev/null; then',
  `    if ${LITTLE_ROOM}; then refuse scratch; fi`,
  '    refuse damaged',
  '  fi',
  '  sleep 1',
  'done',
];

/**
 * A backup made of the files of a server is opened by a server of the same
 * image, next to the copy: from there on it is a copy like any other.
 */
export function baseFiles(family: DumpFamily, job: CopyJob): StepFiles {
  const files = copyFiles(family, job);
  return {
    ...files,
    main: `exec bash ${FILES}/here`,
    here: [
      'set -uo pipefail',
      REFUSE,
      KEEP,
      ...WATCH,
      ...(family.name === 'postgres' ? POSTGRES_HERE : MARIADB_HERE),
      // What it says is collected, and an error of the database has a row in it.
      `bash ${FILES}/quiet &`,
      'wait $!',
      'ENDED=$?',
      'kill "$SERVER" 2> /dev/null; wait "$SERVER" 2> /dev/null',
      'exit "$ENDED"',
    ].join('\n'),
  };
}

/** Of the server in the job, which nobody else signs in to: nothing of the original is needed for it. */
export const baseEnv = (
  family: DumpFamily,
  job: CopyJob,
  from: Pick<DumpFacts, 'user' | 'declared'>,
  password: string,
): Record<string, string> =>
  family.name === 'postgres'
    ? {
        ...copyEnv(job, { host: SCRATCH, port: 5432 }),
        PGDATA: DATA.postgres,
        POSTGRES_USER: from.user,
        POSTGRES_DB: from.declared,
      }
    : {
        ...copyEnv(job, { host: '127.0.0.1', port: LOCAL_PORT }),
        MARIADB_USER: from.user,
        MARIADB_DATABASE: from.declared,
        MARIADB_ROOT_PASSWORD: password,
        FLUI_MARIADB_DATADIR: DATA.mariadb,
        FLUI_MARIADB_WORK_DIR: `${SCRATCH}/work`,
      };

const DAMAGED =
  'This backup is damaged or incomplete, so its data cannot be used. Choose another one.';
const STORAGE_SILENT =
  'The backup storage could not be read, or it did not answer whole, so nothing was loaded. The backup was not changed: check that its storage answers, then try again.';
const UNREAD = {
  damaged: DAMAGED,
  gone: 'This backup is no longer in its storage, so nothing was loaded. Choose another one.',
  silent: STORAGE_SILENT,
};
const NO_SCRATCH =
  'The server ran short of room while this backup was opened, so it was stopped. Free space on it, then ask again.';

export const UNMEASURED =
  'This backup does not say how much it holds, and the account Flui has in the copy may not see how much is loaded, so it could not be stopped before the disk is full. Choose a backup that says it, or set MARIADB_ROOT_PASSWORD on the original and ask again.';

const gb = (kilobytes: string) =>
  Math.max(0, Math.round((Number(kilobytes) / 1024 ** 2) * 10) / 10);

const noRoomToOpen = (needs: string, has: string): string =>
  `Opening this backup takes about ${gb(needs)} GB on the server, which has ${gb(has)} GB for it beside what it keeps free. ` +
  'Free space on it, then ask again.';

export const UNKNOWN_AFTER =
  'Flui cannot tell whether anything was saved up to the moment you chose, because the original does not answer. Start it, or choose the backup without a moment.';

export const ENDED_UNSEEN =
  'It is not known any more how this load ended, as it was asked for more than a day ago. Remove the instance and ask for it again.';

export const NOTHING_AFTER =
  'Nothing was saved after the moment you chose, so the data cannot be brought to it. Choose an earlier one, or the last backup.';

/**
 * Why nothing was loaded, never with a word of what is in the backup. What
 * brings it within reach has only the disk of the server to write to.
 */
export function whyNotRestored(
  before: string,
  step: string,
  ended: string,
  fetched = '',
): string {
  if (/no space left on device|errno:? 28|error 28/i.test(before)) {
    return NO_SCRATCH;
  }
  const log = `${before}\n${step}`;
  const refused = /^FLUI_COPY_REFUSED=(\S+)/m.exec(log)?.[1];
  const disk = /^FLUI_COPY_REFUSED=disk (\d+) (-?\d+)/m.exec(log);
  if (disk) return noRoomToOpen(disk[1], disk[2]);
  switch (refused) {
    case 'damaged':
      return DAMAGED;
    case 'unread':
      return UNREAD[whyUnread(fetched) ?? 'silent'];
    case 'scratch':
      return NO_SCRATCH;
    case 'moment':
      return NOTHING_AFTER;
    case 'unmeasured':
      return UNMEASURED;
  }
  if (refused) return whyRefused(log);
  if (refusalFrom(log)?.unread) return STORAGE_SILENT;
  if (/no base backup|backup set .* not (found|valid)/i.test(log)) {
    return 'There is no backup from before the moment you chose. Choose a later one.';
  }
  if (/\[restore\] REFUSED/.test(log)) return DAMAGED;
  if (
    /could not read from input file|not in gzip format|crc error|unexpected end of file|failed to authenticate decrypted block|does not appear to be a valid archive|bad magic/i.test(
      log,
    )
  ) {
    return DAMAGED;
  }
  if (/ERROR: \[\d+\].*(checksum|file .* missing|unable to open)/i.test(log)) {
    return DAMAGED;
  }
  return whyNotCopied(log, ended)
    .replace('The original, or the database', 'The backup, or the database')
    .replace('while the data was copied', 'while the data was loaded');
}
