import {
  DESCRIBE_DATABASE,
  MORE_ROLES,
  ONLY_ITS_OWN,
} from '../../../backups/services/logical-dump-description.util';
import {
  DEFINERS_OF_DATABASE,
  DUMPS_ITS_OWN,
  NAMED,
} from '../../../backups/services/logical-dump-mariadb.util';
import {
  CHOOSE_DATABASE,
  DATABASES,
  USER_TABLES,
} from '../../../backups/services/logical-dump-postgres.util';
import {
  MARIADB_ONLY_SQL,
  NO_SANDBOX_LINE,
  saidByClients,
} from '../../../backups/services/logical-load.util';
import { missingRole } from '../../../backups/services/logical-dump-load.util';
import {
  DumpFamily,
  MARIADB_CREDENTIALS,
  POSTGRES_CREDENTIALS,
  toolingProbe,
} from '../../../backups/services/logical-dump.util';
import { CNPG_REPLICATION_USER } from '../../../postgres-ha/postgres-ha.constants';
import { HA_REPLICATION_ROLE } from '../../../postgres-ha/utils/postgres-ha-migration.core';
import { FILES, StepFiles } from '../step-scripts.core';
import { COPIED_DEFINERS } from './copied-definers.core';
import { COPIED_ROLES, STANDS_IN } from './copied-roles.core';

/** The database of the instance, as the job that fills it reaches it. */
export interface CopyInto {
  host: string;
  port: number;
  user: string;
  database: string;
  password: string;
  /** Who the applications sign in to a MariaDB as, whoever fills it. */
  app?: string;
}

/** A database the application makes by itself, and the login it uses there. */
export interface OwnDatabase {
  database: string;
  role: string;
  password: string;
}

export interface CopyJob {
  /** Names what the source sees of it. */
  id: string;
  into: CopyInto;
  /** The biggest database the volume of the instance has room for. */
  mostBytes: number;
  own?: OwnDatabase;
  /** The original is highly available, or was on its way there. */
  ha?: boolean;
  /** Which server of such an original is read, when one of them is. */
  from?: ReadFrom;
}

/** Its primary, or the single server that serves again after a move that failed. */
export type ReadFrom = 'primary' | 'single';

/** Where the servers of a highly available PostgreSQL listen for what runs beside them. */
const HA_SOCKET = '/controller/run';
/** Who the operator signs in as there. */
export const OPERATOR_USER = 'postgres';

const REFUSE = 'refuse() { echo "FLUI_COPY_REFUSED=$1"; exit 4; }';

/** Every session on the source is read-only and gives up on a lock instead of queueing for it. */
const ON_THE_SOURCE = `export PGOPTIONS="-c default_transaction_read_only=on -c lock_timeout=10s ${ONLY_ITS_OWN}" PGCONNECT_TIMEOUT=10`;

const PSQL_FLAGS = '-X -q -tA -v ON_ERROR_STOP=1 -v VERBOSITY=terse';
const ASK_SOURCE = `ask() { PGDATABASE="$D" \${WITHIN-} psql -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" ${PSQL_FLAGS} -c "$1"; }`;

/** What a copy of it would need, asked before anything is read. */
const POSTGRES_FACTS = [
  'BYTES=$(ask "SELECT pg_database_size(current_database())")',
  'MAJOR=$(ask "SELECT current_setting(\'server_version_num\')::int / 10000")',
  `LOGINS=$(ask "SELECT count(*) FROM pg_user_mappings")`,
  'EXTENSIONS=$(ask "SELECT string_agg(quote_literal(extname), \',\') FROM pg_extension")',
  // The logins of other servers are kept in it, and would go along.
  'if [ "$LOGINS" -gt 0 ]; then refuse logins; fi',
];

/** With its writes held, another server may have been given what it lacks. */
const NOT_HELD =
  'if [ "$(PGOPTIONS="" ask "SHOW default_transaction_read_only")" = on ]; then refuse held; fi';

const postgresLook = (from?: ReadFrom) => [
  POSTGRES_CREDENTIALS,
  ON_THE_SOURCE,
  ASK_SOURCE,
  ...(from === 'single' ? [NOT_HELD] : []),
  USER_TABLES,
  DATABASES,
  CHOOSE_DATABASE,
  ...POSTGRES_FACTS,
];

const SAY = [
  'echo "FLUI_COPY_DATABASE=$D"',
  'if [ "$D" != "$DECLARED" ]; then echo "FLUI_COPY_OWN=yes"; fi',
  'echo "FLUI_COPY_TABLES=$TABLES"',
  'echo "FLUI_COPY_BYTES=$BYTES"',
  'if [ -n "$LEFT_OUT" ]; then echo "FLUI_COPY_LEFT_OUT=$LEFT_OUT"; fi',
];

const END_DUMP = 'kill -KILL "$(cat "$READER")"';

/**
 * A dump holds a lock on every table it reads until it ends. Harmless, until
 * something wants to change one of them: from then on everybody else waits
 * behind it. The copy gives way instead, and also when it cannot see for a
 * while: those who wait may be what keeps it from asking.
 */
const giveWay = (waiting: string, end: string) =>
  [
    'give_way() {',
    '  WAITED=0; BLIND=0',
    '  WITHIN=$(timeout 10 true 2> /dev/null && echo "timeout 10" || true)',
    '  while sleep 5; do',
    `    if ! N=$(${waiting}); then`,
    '      BLIND=$((BLIND + 1))',
    '      if [ "$BLIND" -lt 3 ]; then continue; fi',
    '      echo "FLUI_COPY_GAVE_WAY=unseen"',
    `      ${END_DUMP}`,
    '      return',
    '    fi',
    '    BLIND=0',
    // Nobody waits there for a copy that reads another.
    `    if [ "$N" -lt 0 ]; then ${END_DUMP}; return; fi`,
    '    if [ "$N" -gt 0 ]; then WAITED=$((WAITED + 1)); else WAITED=0; fi',
    '    if [ "$WAITED" -ge 2 ]; then',
    '      echo "FLUI_COPY_GAVE_WAY=yes"',
    `      ${end}`,
    '      return',
    '    fi',
    '  done',
    '}',
  ].join('\n');

/** The server that answers, and since when: once another took over, or it was started again, it is not the one that is read. */
const whichServer = (from?: ReadFrom) =>
  `concat_ws(' ', ${from === 'primary' ? 'pg_is_in_recovery(), ' : ''}inet_server_addr(), pg_postmaster_start_time())`;

const giveWayPostgres = (from?: ReadFrom) =>
  giveWay(
    `PGAPPNAME=flui-copy-watch ask "SELECT CASE WHEN ${whichServer(from)} = '$SERVER' THEN (SELECT count(*) FROM pg_stat_activity a WHERE EXISTS (SELECT 1 FROM pg_stat_activity d WHERE d.application_name = '$PGAPPNAME' AND d.pid = ANY (pg_blocking_pids(a.pid)))) ELSE -1 END"`,
    `PGAPPNAME=flui-copy-watch ask "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '$PGAPPNAME'" > /dev/null || ${END_DUMP}`,
  );

const WAIT_FOR_ACCESS = (ask: string) => [
  'REACHED=""',
  `for _ in $(seq 1 30); do if ${ask} > /dev/null 2>&1; then REACHED=yes; break; fi; sleep 2; done`,
  'if [ -z "$REACHED" ]; then refuse unreachable; fi',
];

/** What the settings that came along would stop, or make another function answer. */
export const FREE_OF_SETTINGS = `-c default_transaction_read_only=off -c statement_timeout=0 -c lock_timeout=0 -c idle_in_transaction_session_timeout=0 ${ONLY_ITS_OWN}`;

/** `to <database> <command>`: the same command against the instance, with nothing of the source around it. */
const TO_POSTGRES = [
  `THERE="${FREE_OF_SETTINGS}"`,
  'AS="$FLUI_TO_USER"',
  `to() ( still_alone || exit 1; export PGDATABASE="$1" PGOPTIONS="$THERE" PGPASSWORD="$(cat ${FILES}/to.password)" PGAPPNAME="\${ALONE:-flui-copy}"; shift; "$@" )`,
  `tell() { DB="$1"; shift; to "$DB" psql -h "$FLUI_TO_HOST" -p "$FLUI_TO_PORT" -U "$AS" ${PSQL_FLAGS} "$@"; }`,
];

/** The one a server was made with, which cannot go, and which nothing says is needed. */
const FIRST_ROLE = 10;

/**
 * Takes out who the servers of a highly available original sign in as, and who
 * was there for the load alone. A restore stops at a grant to somebody who is
 * not there, so only after it.
 */
export const withoutItsServers = ({
  ha,
  own,
}: Pick<CopyJob, 'ha' | 'own'>): string =>
  [
    String.raw`tell "$INTO" -c "DO \$gone\$ DECLARE r text; BEGIN`,
    `  FOR r IN SELECT rolname FROM pg_roles WHERE (rolname IN (${[
      CNPG_REPLICATION_USER,
      HA_REPLICATION_ROLE,
      ...(ha && own?.role !== OPERATOR_USER ? [OPERATOR_USER] : []),
    ]
      .map(literal)
      .join(
        ', ',
      )}) OR shobj_description(oid, 'pg_authid') = ${literal(STANDS_IN)}) AND oid <> ${FIRST_ROLE} AND rolname <> current_user LOOP`,
    ...[
      'REASSIGN OWNED BY %I TO CURRENT_USER',
      'DROP OWNED BY %I',
      'DROP ROLE %I',
    ].map((sql) => `    EXECUTE format('${sql}', r);`),
    String.raw`  END LOOP; END \$gone\$" > /dev/null`,
  ].join('\n');

/** What is left once the data is in. The settings last: none of them is for the load. */
export const settled = (job: Pick<CopyJob, 'ha' | 'own'>): string[] => [
  'if [ "$ROLES" = taken ]; then settle_roles; fi',
  withoutItsServers(job),
  // It runs what the indexes are made with, as their owners. Nothing is lost without it.
  'tell "$INTO" -c "SET search_path = public" -c "ANALYZE" > /dev/null || true',
  'if [ "$ROLES" = taken ]; then take_settings; fi',
  'named_again',
  'if [ "$ROLES" = taken ]; then say_roles; fi',
  'if [ "$ROLES" = lost ]; then echo "FLUI_COPY_ROLES=lost"; fi',
  'still_alone || exit 1',
];

/** A database the application makes by itself, before its data. */
export const OF_ITS_OWN = [
  '  make_roles tell "$FLUI_TO_DB" > /dev/null',
  '  there "$INTO"',
  '  make_database tell "$FLUI_TO_DB" > /dev/null',
  `  tell "$FLUI_TO_DB" -f ${FILES}/to.role > /dev/null`,
  '  forget_defaults tell "$INTO" > /dev/null',
  '  KEEP=""',
  '  ROLES=taken',
];

/** What else the database needs is brought, or the copy fails: owned by somebody else, code of theirs would run as its user. */
export const rolesTaken = (take: string): string[] => [
  `  if ! ${take}; then refuse "roles make"; fi`,
  '  KEEP=""',
  '  ROLES=taken',
];

const postgresCopy = ({ ha, own, from }: CopyJob) => [
  'set -euo pipefail',
  REFUSE,
  ...postgresLook(from),
  ...SAY,
  DESCRIBE_DATABASE,
  MORE_ROLES,
  COPIED_ROLES,
  ...TO_POSTGRES,
  ...WAIT_FOR_ACCESS('reach "$U"'),
  'trap named_at_last EXIT',
  'named_again',
  // A row that does not fit is in what the server writes down of it, and that is collected too.
  `MAY_ALL=$(tell "$FLUI_TO_DB" -c "SELECT current_setting('is_superuser')")`,
  'if [ "$MAY_ALL" = on ]; then THERE="$THERE -c log_min_messages=panic -c log_min_error_statement=panic"; fi',
  'if [ "$BYTES" -gt "$FLUI_MOST_BYTES" ]; then refuse room; fi',
  `TO_MAJOR=$(tell "$FLUI_TO_DB" -c "SELECT current_setting('server_version_num')::int / 10000")`,
  'if [ "$TO_MAJOR" -lt "$MAJOR" ]; then refuse "version $MAJOR $TO_MAJOR"; fi',
  `MISSING=$(tell "$FLUI_TO_DB" -c "SELECT string_agg(x, ', ') FROM unnest(ARRAY[$EXTENSIONS]) x WHERE x NOT IN (SELECT name FROM pg_available_extensions)")`,
  'if [ -n "$MISSING" ]; then refuse "extension $MISSING"; fi',
  'INTO="$FLUI_TO_DB"',
  'KEEP="--no-owner --no-acl"',
  'ROLES=""',
  'MORE=$(more_roles "$D")',
  'if [ "$D" != "$DECLARED" ]; then',
  '  if [ "$D" != "${FLUI_OWN_DATABASE:-}" ] || [ "$U" != "$FLUI_TO_USER" ]; then refuse "database $D"; fi',
  '  DESCRIPTION=$(describe_database "$D")',
  '  if ! without_passwords; then refuse passwords; fi',
  '  INTO="$D"',
  ...OF_ITS_OWN,
  'elif [ "$MAY_ALL" != on ]; then',
  // Nothing there runs with more rights than the application itself has.
  '  if [ "$MORE" -gt 0 ]; then ROLES=lost; fi',
  'elif [ "$MORE" -gt 0 ]; then',
  '  if ! DESCRIPTION=$(describe_database "$D"); then',
  '    if ask "SELECT 1" > /dev/null; then refuse "roles read"; fi',
  '    exit 1',
  '  fi',
  ...rolesTaken('take_roles "$U"'),
  'elif ! goes_by "$U"; then refuse "roles make"',
  'fi',
  'export PGAPPNAME="flui-copy-$FLUI_COPY_ID"',
  `which_server() { ask "SELECT ${whichServer(from)}"; }`,
  'SERVER=$(which_server)',
  ...(from === 'primary'
    ? ['case "$SERVER" in t*) refuse follower ;; esac']
    : []),
  giveWayPostgres(from),
  'READER=$(mktemp)',
  'give_way &',
  'WATCH=$!',
  `trap 'kill "$WATCH" 2> /dev/null || true; named_at_last' EXIT`,
  'FAILED=""; NOW=""',
  String.raw`NAME=$(printf '%s' "$INTO" | sed "s/[\\\\']/\\\\&/g")`,
  // What another server is followed with holds a login of its own.
  'dump() { echo "$BASHPID" > "$READER"; export PGDATABASE="$D"; exec pg_dump -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -Fc -Z0 --lock-wait-timeout=10000 --no-publications --no-subscriptions $KEEP; }',
  'if [ "$ROLES" = taken ]; then',
  '  THROUGH=$(mktemp -u); mkfifo "$THROUGH"',
  '  dump > "$THROUGH" &',
  '  DUMPER=$!',
  '  load_there < "$THROUGH" || FAILED=yes',
  '  wait "$DUMPER" || FAILED=yes',
  'else',
  `  ( dump ) | to "$INTO" pg_restore -h "$FLUI_TO_HOST" -p "$FLUI_TO_PORT" -U "$AS" -d "dbname='$NAME'" --clean --if-exists --single-transaction --exit-on-error $KEEP || FAILED=yes`,
  'fi',
  // Of a single one all is there by now, whatever became of it since.
  ...(from === 'primary' ? [] : ['if [ -n "$FAILED" ]; then']),
  // Another may need a while to take over.
  'for _ in $(seq 1 30); do if NOW=$(which_server 2> /dev/null); then break; fi; NOW=""; sleep 2; done',
  'if [ -n "$NOW" ] && [ "$NOW" != "$SERVER" ]; then echo "FLUI_COPY_MOVED=yes"; exit 1; fi',
  'if [ -n "$FAILED" ]; then',
  '  if [ "$ROLES" = taken ]; then say_why_not; fi',
  '  exit 1',
  'fi',
  ...(from === 'primary'
    ? ['if [ -z "$NOW" ]; then refuse silent; fi']
    : ['fi']),
  ...settled({ ha, own }),
  'echo FLUI_COPY_DONE=yes',
];

const ASK_MARIADB =
  'ask() { ${WITHIN-} "$CLIENT" --connect-timeout=10 -h "$FLUI_DB_HOST" -P "$FLUI_DB_PORT" -u "$U" -N -B -e "$1" "$DB"; }';

const MARIADB_LOOK = [
  MARIADB_CREDENTIALS,
  'CLIENT=$(command -v mariadb || command -v mysql)',
  ASK_MARIADB,
  'D="$DB"; DECLARED="$DB"',
  // Only told, so it neither waits for work in another database nor stops the copy.
  `LEFT_OUT=$(ask "SET SESSION lock_wait_timeout = 2; SELECT COALESCE(GROUP_CONCAT(DISTINCT table_schema ORDER BY table_schema SEPARATOR ', '), '') FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND BINARY table_schema <> DATABASE() AND table_schema NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')") || LEFT_OUT=""`,
  `TABLES=$(ask "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'")`,
  'BYTES=$(ask "SELECT CAST(COALESCE(SUM(data_length + index_length), 0) AS UNSIGNED) FROM information_schema.tables WHERE table_schema = DATABASE()")',
  'MAJOR=$(ask "SELECT SUBSTRING_INDEX(VERSION(), \'.\', 1)")',
  `UNEVEN=$(ask "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' AND engine <> 'InnoDB'")`,
  // Only InnoDB shows one moment of its data while others write.
  'if [ "$UNEVEN" -gt 0 ]; then refuse uneven; fi',
  // Without it nobody could see who waits for the copy, which then could not give way.
  `SEES=$(ask "SELECT COUNT(*) FROM information_schema.user_privileges WHERE privilege_type = 'PROCESS' AND REPLACE(grantee, '''', '') = CURRENT_USER()")`,
  'if [ "$SEES" -eq 0 ]; then refuse unseen; fi',
  DEFINERS_OF_DATABASE,
  DUMPS_ITS_OWN,
  NAMED,
  'may_dump ask',
  'if [ -n "$OTHERS" ]; then refuse "definers $(named ask <<< "$OTHERS")"; fi',
];

/**
 * The same for MariaDB, which lets go of the table as soon as nobody reads what
 * it sends. It does not say whose lock is waited for, so whoever waits for one
 * counts, from any database: a table can be changed from another.
 */
const GIVE_WAY_MARIADB = giveWay(
  `ask "SELECT COUNT(*) FROM information_schema.processlist WHERE state LIKE 'Waiting for % metadata lock'"`,
  END_DUMP,
);

const MARIADB_COPY = [
  'set -euo pipefail',
  REFUSE,
  ...MARIADB_LOOK,
  ...SAY,
  `tell() ( MYSQL_PWD="$(cat ${FILES}/to.password)"; export MYSQL_PWD; exec "$CLIENT" -h "$FLUI_TO_HOST" -P "$FLUI_TO_PORT" -u "$FLUI_TO_USER" -N -B "$@" "$FLUI_TO_DB" )`,
  ...WAIT_FOR_ACCESS('tell -e "SELECT 1"'),
  'if [ "$BYTES" -gt "$FLUI_MOST_BYTES" ]; then refuse room; fi',
  `TO_MAJOR=$(tell -e "SELECT SUBSTRING_INDEX(VERSION(), '.', 1)")`,
  'if [ "$TO_MAJOR" -lt "$MAJOR" ]; then refuse "version $MAJOR $TO_MAJOR"; fi',
  'DUMP=$(command -v mariadb-dump || command -v mysqldump)',
  COPIED_DEFINERS,
  'RIGHTS=""',
  'if [ "$U" = root ]; then RIGHTS=$(ask "$RIGHTS_SQL"); fi',
  'take_definers "${MARIADB_USER:-${MYSQL_USER:-}}"',
  GIVE_WAY_MARIADB,
  'READER=$(mktemp)',
  'give_way &',
  'WATCH=$!',
  `trap 'kill "$WATCH" 2> /dev/null || true' EXIT`,
  `{ echo "$BASHPID" > "$READER"; exec "$DUMP" -h "$FLUI_DB_HOST" -P "$FLUI_DB_PORT" -u "$U" --single-transaction --skip-lock-tables --quick $EXTRA "$DB"; } | ${NO_SANDBOX_LINE} | renamed | tell ${MARIADB_ONLY_SQL}`,
  'settle_definers',
  'echo FLUI_COPY_DONE=yes',
];

const quoted = (text: string) => `'${text.replaceAll("'", String.raw`'\''`)}'`;

/**
 * Run by the database itself: it only asks. The servers of a highly available
 * one know nothing of the application, and let in whoever is already there.
 */
export const lookScript = (
  family: DumpFamily,
  from?: ReadFrom,
  database = '',
): string =>
  [
    'set -euo pipefail',
    REFUSE,
    `export FLUI_DB_HOST=${from === 'primary' ? quoted(HA_SOCKET) : '127.0.0.1'} FLUI_DB_PORT=${family.defaultPort}`,
    ...(from === 'primary'
      ? [
          `export POSTGRES_USER='${OPERATOR_USER}' POSTGRES_DB=${quoted(database)}`,
        ]
      : []),
    toolingProbe(family),
    ...(family.name === 'postgres' ? postgresLook(from) : MARIADB_LOOK),
    ...SAY,
    'echo "FLUI_COPY_MAJOR=$MAJOR"',
  ].join('\n');

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;
const identifier = (text: string) => `"${text.replaceAll('"', '""')}"`;

/** What a program says when it fails, as far as anybody needs it. */
const TROUBLE = {
  room: 'No space left on device|could not (extend|write)|disk full',
  locked: 'lock timeout|due to statement timeout',
  gone: "connection to server|server closed the connection|terminating connection|could not (receive|send) data|could not translate host name|Lost connection|Can't connect",
  // The whole line: a row that does not fit is quoted in the ones after it.
  role: '^pg_restore: error: could not execute query: ERROR:  role ".+" does not exist$',
  // Without root nothing can run as anybody else.
  definers: 'ERROR (1227|1419) ',
  tools: 'MISSING:[^ ]+|the data is in several others',
};
const TROUBLES = Object.values(TROUBLE).join('|').replaceAll("'", '.');

/**
 * What a pod prints is collected, and what a database answers when a row does
 * not fit has the row in it. Only what is known to have none gets out.
 */
const QUIET = [
  'set -o pipefail',
  saidByClients('FLUI_COPY_'),
  `{ bash ${FILES}/copy 2>&1 >&3 | said_by_clients; } 3>&1 | while IFS= read -r LINE; do`,
  '  case "$LINE" in',
  String.raw`    FLUI_COPY_*) printf "%s\n" "$LINE" ;;`,
  String.raw`    *) printf "%s\n" "$LINE" | grep -oiE '${TROUBLES}' || true ;;`,
  '  esac',
  'done',
].join('\n');

/** From one database straight into the other: nothing of it is ever written anywhere else. */
export function copyFiles(family: DumpFamily, job: CopyJob): StepFiles {
  const { into, own } = job;
  const lines = family.name === 'postgres' ? postgresCopy(job) : MARIADB_COPY;
  return {
    'to.password': into.password,
    'to.role': own
      ? `ALTER ROLE ${identifier(own.role)} PASSWORD ${literal(own.password)};\n`
      : '',
    copy: lines.join('\n'),
    main: `exec bash ${FILES}/quiet`,
    quiet: QUIET,
  };
}

export const copyEnv = (
  { id, into, mostBytes, own }: CopyJob,
  from: { host: string; port: number },
): Record<string, string> => ({
  FLUI_DB_HOST: from.host,
  FLUI_DB_PORT: String(from.port),
  FLUI_TO_HOST: into.host,
  FLUI_TO_PORT: String(into.port),
  FLUI_TO_USER: into.user,
  FLUI_TO_DB: into.database,
  FLUI_MOST_BYTES: String(mostBytes),
  FLUI_COPY_ID: id,
  ...(own ? { FLUI_OWN_DATABASE: own.database } : {}),
  ...(into.app ? { FLUI_TO_APP: into.app } : {}),
});

/** What the database, or the job, said of itself. */
export interface CopyFacts {
  database: string;
  /** It is one the application made by itself. */
  own: boolean;
  tables: number;
  bytes: number;
  major: string | null;
  leftOut: string[];
}

const said = (log: string, name: string): string | null =>
  new RegExp(`^FLUI_COPY_${name}=(.*)$`, 'm').exec(log)?.[1].trim() ?? null;

export function factsIn(log: string): CopyFacts | null {
  const database = said(log, 'DATABASE');
  if (!database) return null;
  return {
    database,
    own: said(log, 'OWN') === 'yes',
    tables: Number(said(log, 'TABLES') ?? 0),
    bytes: Number(said(log, 'BYTES') ?? 0),
    major: said(log, 'MAJOR'),
    leftOut: said(log, 'LEFT_OUT')?.split(', ') ?? [],
  };
}

const GIVE_ROOT = 'Set MARIADB_ROOT_PASSWORD on the original, then ask again.';

const NO_ROOM =
  'The database of the copy has no room for it. Give the database of the original a bigger volume, then ask again.';

/** Why it was refused before anything was read; null when it was not. */
export function whyRefused(log: string): string | null {
  const missing = /MISSING:(\S+)/.exec(log);
  if (missing) return `Its image has no ${missing[1]}, which the copy needs.`;
  if (log.includes('the data is in several others')) {
    return 'Its data is spread over several databases of the same server, and only one can be copied.';
  }
  const refused = said(log, 'REFUSED');
  if (!refused) return null;
  const [why, ...more] = refused.split(' ');
  const rest = more.join(' ');
  switch (why) {
    case 'room':
      return NO_ROOM;
    case 'version':
      return `The original runs version ${more[0]} and the copy version ${more[1]}, which is older and cannot take its data. Ask for a new copy.`;
    case 'extension':
      return `The original uses ${rest}, which the image of the copy does not have.`;
    case 'database':
      return `Its data is in "${rest}", a database the application made by itself, and Flui does not know how the copy signs in to it.`;
    case 'logins':
      return 'It keeps the logins of other database servers, which would go into the copy with its data. Remove those user mappings from the original first.';
    case 'uneven':
      return 'Some of its tables are not InnoDB, so they cannot be copied as they are at one moment while the original runs. Convert them first.';
    case 'unseen':
      return 'The account Flui has there may not see what else is connected, so it could not tell when the copy keeps the original waiting. Give it the PROCESS privilege, or set MARIADB_ROOT_PASSWORD on the original.';
    case 'definers':
      return `Something in its database runs as ${rest}, and without the password of root the copy cannot have those accounts. ${GIVE_ROOT}`;
    case 'accounts':
      return `Something in its database runs as ${rest}, and those accounts could not be made in the copy.`;
    case 'held':
      return 'Its writes are held since a move to high availability that did not end, so Flui does not know which of its servers has all its data. Finish the move, then ask again.';
    case 'follower':
      return 'The server that answered for the original does not take the writes: another is taking over. Nothing was copied. Ask again in a moment.';
    case 'silent':
      return 'The original stopped answering before Flui could tell that the same server was read to the end, so the copy was not kept. Ask again once it is well.';
    case 'roles':
      return rest === 'read'
        ? 'Others than its user own something in the original, or may do something there, and its user may not read who they are. Make that user a superuser of the original, or give it all they own, then ask again.'
        : 'Others than its user own something in the original, or may do something there, and they could not be made in the database of the copy. Take from the original the roles it does not need, then ask again.';
    case 'rows':
      return `The owner of these may not use the schema they are in, or cannot be told for certain, and their rows only go in with the rights of who owns them: ${rest}. Give each owner that right in the original (GRANT USAGE ON SCHEMA), then ask again.`;
    case 'owners':
      return `${rest} roles own tables in the original, more than can put their rows in at once. Give the tables of some of them to another, then ask again.`;
    case 'unreachable':
      return 'The database of the copy did not answer.';
    default:
      return 'Its passwords could not be left out of the copy.';
  }
}

/** What went wrong while it was copied, never with a word of what was in it. */
export function whyNotCopied(log: string, ended: string): string {
  const refused = whyRefused(log);
  if (refused) return refused;
  if (said(log, 'MOVED')) {
    return 'The server of the original changed, or was started again, while its data was copied. The copy stopped and nothing of it was kept. Ask again once the original is well.';
  }
  if (said(log, 'GAVE_WAY') === 'unseen') {
    return 'Flui could no longer see whether the copy kept the original waiting, so the copy gave way. Ask again when the original is less busy.';
  }
  if (said(log, 'GAVE_WAY')) {
    return 'Something in the original was waiting for a table the copy was reading, so the copy gave way. Ask again when the original is not being changed.';
  }
  const told = (words: string) => new RegExp(words, 'i').test(log);
  if (told(TROUBLE.room)) return NO_ROOM;
  if (told(TROUBLE.locked)) {
    return 'A table of the original was being changed, and the copy did not wait for it. Ask again when it is over.';
  }
  if (told(TROUBLE.gone)) {
    return 'The original, or the database of the copy, stopped answering while the data was copied.';
  }
  const owner = said(log, 'ROWS_OF');
  if (owner) {
    return `What "${owner}" owns could not go in with the rights it has. A check, a generated column or a key of its tables uses something it may not use, such as a function or a schema, or a row does not pass one. Correct that in the original, then ask again.`;
  }
  if (told(TROUBLE.definers)) {
    return `Something in its database runs as another account, and without the password of root the copy cannot have it. ${GIVE_ROOT}`;
  }
  const role = missingRole(log);
  if (role) {
    return `It needs the role "${role}", which the database of the copy does not have, and Flui could not make it there.`;
  }
  return ended;
}

const MOST_NAMES = 8;

/** Of a copy whose original has roles or accounts of its own, what became of them. */
export function toldOfRoles(log: string): string {
  if (said(log, 'ROLES') === 'lost') {
    return 'Its other roles and what they may do were not copied, because its user may not read them or make them.';
  }
  const some = (what: string): string | null => {
    const names = said(log, what)?.split(', ') ?? [];
    const more = names.length - MOST_NAMES;
    const shown = names.slice(0, MOST_NAMES).join(', ');
    return shown && `${shown}${more > 0 ? ` and ${more} more` : ''}`;
  };
  const settings = some('SETTINGS');
  const views = some('VIEWS');
  const renamed = said(log, 'RENAMED');
  const unset = some('NO_PASSWORD');
  const closed = some('CLOSED');
  const gone = some('GONE');
  const unknown = some('UNKNOWN');
  const less = some('LESS');
  return [
    unset &&
      `Passwords are not copied: set one for ${unset} before anything signs in with it.`,
    views &&
      `These materialized views are empty, because their owner cannot compute them: run REFRESH MATERIALIZED VIEW for ${views}.`,
    settings &&
      `These settings of its roles and its database were not copied, as they may hold keys or personal data: ${settings}.`,
    renamed &&
      `A role of the original has the name of the user of the copy: here it is called "${renamed}".`,
    closed &&
      `Nobody can sign in as these accounts, which are in the copy for what runs as them: ${closed}. Where something has to, set a password for it and unlock it.`,
    gone &&
      `These accounts did not exist in the original either: ${gone}. What runs as them does not work in the copy, as there.`,
    unknown &&
      `The backup does not say what these accounts may do, so they are not in the copy, and what runs as them does not work there: ${unknown}.`,
    less &&
      `These accounts may do more in the original than in the copy, where they have only its database: ${less}.`,
  ]
    .filter(Boolean)
    .join(' ');
}
