import { FILES } from '../../step-scripts.core';
import { CopyEngine, notOlder, waitFor } from './copy-engine.core';
import { noteOf } from '../../../core/copy-notes.core';

/**
 * With half a processor for the copy, 9 GB as they are before compression, in
 * 452 tables, took eight minutes, and 9.5 GB took six on another day: up to
 * half of it is for the tables.
 */
const MOST_BYTES = 9 * 1024 ** 3;
const MOST_TABLES = 450;
const MOST = `${MOST_BYTES / 1024 ** 3} GB before compression, or ${MOST_TABLES} tables`;

const OWN = `database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA')`;
const KEEPS_ROWS = `(engine LIKE '%MergeTree' AND engine NOT LIKE 'Replicated%' AND engine NOT LIKE 'Shared%') OR engine IN ('Log', 'TinyLog', 'StripeLog', 'Memory')`;
/** Made on the copy once every row is there, so that no view counts one twice. */
const READS_OTHERS = `engine IN ('View', 'MaterializedView', 'Merge')`;
const INNER = `name LIKE '.inner%'`;
const ELSEWHERE = `(create_table_query LIKE '%[HIDDEN]%' OR match(engine, '^(MySQL|PostgreSQL|MaterializedPostgreSQL|MongoDB|SQLite|Redis|S3|URL|Azure|HDFS|Hudi|Iceberg|Paimon|DeltaLake|COSN|OSS|GCS|Distributed|Kafka|RabbitMQ|NATS|ODBC|JDBC|YTsaurus|ArrowFlight)'))`;
/** Those that stay among its own tables. Any other a view reads through goes out of them: to a server, an address, a file or a program. */
const STAYS = [
  'dictionary',
  'format',
  'generateRandom',
  'generateSeries',
  'generate_series',
  'loop',
  'merge',
  'mergeTreeIndex',
  'mergeTreeProjection',
  'null',
  'numbers',
  'numbers_mt',
  'primes',
  'values',
  'view',
  'viewExplain',
  'viewIfPermitted',
  'zeros',
  'zeros_mt',
];
const GOES_OUT = `match(create_table_query, (SELECT concat('(?i)(^|[^a-z0-9_.])(', arrayStringConcat(groupArray(name), '|'), ')[[:space:]]*[(]') FROM system.table_functions WHERE name NOT IN (${STAYS.map((n) => `'${n}'`).join(', ')})))`;
const FOUND = `concat(database, '.', name)`;

/** Written with `char`, as it goes through a shell: 96 is the quote of a name, 92 what escapes it. */
const quoted = (name: string) =>
  `concat(char(96), replaceAll(replaceAll(${name}, char(92), char(92, 92)), char(96), char(92, 96)), char(96))`;

/** A view that keeps its rows itself, and not in a table named after \`TO\`. */
const KEEPS_ITS_OWN = (() => {
  const names = (n: string) => `[${n}, ${quoted(n)}]`;
  return `engine = 'MaterializedView' AND NOT arrayExists(d -> arrayExists(n -> startsWith(create_table_query, concat('CREATE MATERIALIZED VIEW ', d, '.', n, ' TO ')), ${names('name')}), ${names('database')})`;
})();

/** What it asks leaves no trace in the logs the original keeps as tables. */
const SOURCE = [
  'set -euo pipefail',
  'export CLICKHOUSE_USER="${CLICKHOUSE_USER:-default}" CLICKHOUSE_PASSWORD="${CLICKHOUSE_PASSWORD:-}"',
  'client() { clickhouse-client --host "$FLUI_DB_HOST" --port "$FLUI_DB_PORT" --connect_timeout 10 --log_queries=0 --query_profiler_real_time_period_ns=0 --query_profiler_cpu_time_period_ns=0 "$@"; }',
  'asked() { client --readonly=2 --max_threads=1 --format TSVRaw --query "$1"; }',
  'ask() {',
  '  asked "$1" && return',
  '  asked "SELECT 1" > /dev/null 2>&1 && echo FLUI_COPY_FAILED=source >&2 || echo FLUI_COPY_FAILED=gone >&2',
  '  return 1',
  '}',
  'VERSION=$(asked "SELECT version()" 2>&1) || case "$VERSION" in',
  '  *AUTHENTICATION_FAILED*) refuse password ;;',
  '  *) echo FLUI_COPY_FAILED=gone; exit 5 ;;',
  'esac',
  `BYTES=$(ask "SELECT toUInt64(ifNull(sum(total_bytes), 0)) FROM system.tables WHERE ${OWN}")`,
  `TABLES=$(ask "SELECT count() FROM system.tables WHERE ${OWN} AND NOT ${INNER} AND (${KEEPS_ROWS})")`,
  `OLD=$(ask "SELECT name FROM system.databases WHERE engine = 'Ordinary' AND ${OWN.replace('database', 'name')} LIMIT 1")`,
  String.raw`if [ -n "$OLD" ]; then refuse "unsupported The database \"$OLD\", of the old kind Ordinary,"; fi`,
  `OUTSIDE=$(ask "SELECT name FROM system.databases WHERE ${OWN.replace('database', 'name')} AND engine != 'Atomic' LIMIT 1")`,
  `if [ -z "$OUTSIDE" ]; then OUTSIDE=$(ask "SELECT ${FOUND} FROM system.tables WHERE ${OWN} AND ${ELSEWHERE} LIMIT 1"); fi`,
  'if [ -n "$OUTSIDE" ]; then refuse "outside $OUTSIDE"; fi',
  `OUT=$(ask "SELECT ${FOUND} FROM system.tables WHERE ${OWN} AND ${GOES_OUT} LIMIT 1")`,
  String.raw`if [ -n "$OUT" ]; then refuse "unsupported \"$OUT\", which reads from outside its database,"; fi`,
  // What waits in a Buffer, or is only in the memory of a Set, is not read whole.
  `KIND=$(ask "SELECT concat('The table ', char(34), ${FOUND}, char(34), ', of the engine ', engine, ',') FROM system.tables WHERE ${OWN} AND NOT (${KEEPS_ROWS} OR ${READS_OTHERS} OR engine = 'Null') LIMIT 1")`,
  'if [ -n "$KIND" ]; then refuse "unsupported $KIND"; fi',
  `WHOLE_BYTES=$(ask "SELECT toUInt64(ifNull(sum(total_bytes_uncompressed), 0)) FROM system.tables WHERE ${OWN}")`,
  `if [ "$WHOLE_BYTES" -gt ${MOST_BYTES} ] || [ "$TABLES" -gt ${MOST_TABLES} ]; then refuse "big ${MOST}"; fi`,
  // On the copy it would start by itself, and change what is being put there.
  `REFRESHED=$(ask "SELECT concat(database, '.', name) FROM system.tables WHERE ${OWN} AND engine = 'MaterializedView' AND match(create_table_query, 'REFRESH (EVERY|AFTER) ') LIMIT 1")`,
  String.raw`if [ -n "$REFRESHED" ]; then refuse "unsupported The view \"$REFRESHED\", which refreshes itself,"; fi`,
  'echo "FLUI_COPY_DATABASE=${CLICKHOUSE_DB:-default}"',
  'echo "FLUI_COPY_TABLES=$TABLES"',
  'echo "FLUI_COPY_BYTES=$BYTES"',
];

/** Of the changes to a table, only a `DROP … SYNC` waits for whoever reads it. The copy gives way to one of what it is reading. */
const GIVE_WAY = [
  'give_way() {',
  '  while sleep 5; do',
  '    read -r READ_DB READ_NAME < /tmp/flui-reading 2> /dev/null || continue',
  String.raw`    N=$(asked "WITH base64Decode('$READ_DB') AS d, base64Decode('$READ_NAME') AS n SELECT count() FROM system.processes WHERE query_kind = 'Drop' AND elapsed > 8 AND (position(query, n) > 0 OR position(query, ${quoted('n')}) > 0 OR (match(query, '(?i)^\\s*DROP\\s+DATABASE') AND position(query, d) > 0))" 2> /dev/null) || continue`,
  '    if [ "$N" -gt 0 ]; then',
  '      echo "FLUI_COPY_GAVE_WAY=yes"',
  '      touch /tmp/flui-gave-way',
  '      kill -KILL "$(cat /tmp/flui-reader)" 2> /dev/null || true',
  '      return',
  '    fi',
  '  done',
  '}',
];

/** One a line, each field in base64: a name may hold anything. */
const listed = (fields: string[], where: string) =>
  `ask "SELECT concat(${fields.map((f) => `base64Encode(toString(${f}))`).join(", ' ', ")}) FROM system.tables WHERE ${OWN} AND ${where}"`;

const MADE = `replaceRegexpOne(create_table_query, ' DEFINER = [^ ]+', ' DEFINER = CURRENT_USER')`;

const COPY = [
  ...SOURCE,
  `tell() { CLICKHOUSE_USER="$FLUI_TO_USER" CLICKHOUSE_PASSWORD="$(cat ${FILES}/to.password)" clickhouse-client --host "$FLUI_TO_HOST" --port "$FLUI_TO_PORT" --connect_timeout 10 "$@"; }`,
  ...waitFor('tell --query "SELECT 1"'),
  'if [ "$BYTES" -gt "$FLUI_MOST_BYTES" ]; then refuse room; fi',
  'COPY_VERSION=$(tell --query "SELECT version()")',
  notOlder('VERSION', 'COPY_VERSION'),
  ...GIVE_WAY,
  'give_way &',
  'WATCH=$!',
  `trap 'kill "$WATCH" 2> /dev/null || true' EXIT`,
  'plain() { printf "%s" "$1" | base64 -d; }',
  // `rows <from> <to> <columns>`: one query reads what the table held when it began, and the copy has to have taken as many rows as it gave.
  'rows() {',
  '  if [ -z "$3" ]; then fail removed; fi',
  '  if [ "$(asked "SELECT count() FROM (SELECT 1 FROM $1 LIMIT 1)" 2> /dev/null)" = 0 ]; then return; fi',
  '  echo "$DB $NAME" > /tmp/flui-reading',
  '  {',
  `    { echo "$BASHPID" > /tmp/flui-reader; exec clickhouse-client --host "$FLUI_DB_HOST" --port "$FLUI_DB_PORT" --log_queries=0 --query_profiler_real_time_period_ns=0 --query_profiler_cpu_time_period_ns=0 --readonly=2 --max_threads=1 --processed-rows --query "SELECT $3 FROM $1 INTO OUTFILE '/dev/fd/3' APPEND FORMAT Native" 3>&1 > /tmp/flui-gave 2> /tmp/flui-said-from; } |`,
  '      tell --optimize_on_insert=0 --insert_allow_materialized_columns=1 --max_insert_threads=1 --processed-rows --query "INSERT INTO $2 ($3) FORMAT Native" > /tmp/flui-took 2> /tmp/flui-said-to',
  '  } || {',
  '    if [ -e /tmp/flui-gave-way ]; then exit 5; fi',
  // Emptied since it was looked at. One that could not be read says the same, and why.
  '    if [ "$(cat /tmp/flui-gave)" = "Processed rows: 0" ] && [ ! -s /tmp/flui-said-from ]; then return; fi',
  '    if grep -qE "NOT_ENOUGH_SPACE|No space left" /tmp/flui-said-to; then refuse room; fi',
  '    asked "SELECT 1" > /dev/null 2>&1 && tell --query "SELECT 1" > /dev/null 2>&1 || fail gone',
  // One that ends before the other leaves it with a line to nobody.
  '    case "$(cat /tmp/flui-said-from)" in',
  "      '' | *'Broken pipe'*) fail refused ;;",
  // It may be back already, and did not say all of it.
  '      *NETWORK_ERROR* | *ATTEMPT_TO_READ_AFTER_EOF* | *SOCKET_TIMEOUT*) fail gone ;;',
  '      *UNKNOWN_TABLE* | *UNKNOWN_DATABASE*) fail removed ;;',
  '      *ACCESS_DENIED*) refuse denied ;;',
  '      *) fail source ;;',
  '    esac',
  '  }',
  '  GAVE=$(tr -dc 0-9 < /tmp/flui-gave); TOOK=$(tr -dc 0-9 < /tmp/flui-took)',
  '  if [ "${GAVE:-0}" != "${TOOK:-0}" ]; then fail "lost $(plain "$NAME")"; fi',
  '}',
  `columns() { ask "SELECT arrayStringConcat(groupArray(${quoted('name')}), ', ') FROM (SELECT name FROM system.columns WHERE database = base64Decode('$1') AND table = base64Decode('$2') AND default_kind NOT IN ('ALIAS', 'EPHEMERAL') ORDER BY position)"; }`,
  `ask "SELECT concat('CREATE DATABASE IF NOT EXISTS ', ${quoted('name')}, ';') FROM system.databases WHERE ${OWN.replace('database', 'name')}" > /tmp/flui-databases`,
  'tell --multiquery < /tmp/flui-databases',
  `WHOLE=$(${listed(['database', 'name', `concat(${quoted('database')}, '.', ${quoted('name')})`, `if(${KEEPS_ROWS}, 'rows', 'none')`, MADE], `NOT ${INNER} AND NOT (${READS_OTHERS})`)})`,
  'while read -r DB NAME AT KEEPS MADE; do',
  '  if [ -z "$DB" ]; then continue; fi',
  '  plain "$MADE" | tell --multiquery || fail refused',
  '  if [ "$(plain "$KEEPS")" = none ]; then continue; fi',
  '  AT=$(plain "$AT")',
  '  rows "$AT" "$AT" "$(columns "$DB" "$NAME")"',
  'done <<< "$WHOLE"',
  `LEFT=$(${listed(['database', 'name', `concat(${quoted('database')}, '.', ${quoted('name')})`, `if(${KEEPS_ITS_OWN}, toString(uuid), '-')`, MADE], READS_OTHERS)})`,
  // One may read another, so they are tried again until each finds what it reads.
  'while [ -n "$LEFT" ]; do',
  '  AGAIN=""',
  '  while read -r DB NAME AT ID MADE; do',
  String.raw`    if ! plain "$MADE" | tell --multiquery; then AGAIN="$AGAIN$DB $NAME $AT $ID $MADE"$'\n'; continue; fi`,
  '    ID=$(plain "$ID")',
  '    if [ "$ID" = - ]; then continue; fi',
  '    INNER=".inner_id.$ID"',
  '    HELD=$(printf "%s" "$INNER" | base64 -w 0)',
  '    COLUMNS_=$(columns "$DB" "$HELD")',
  '    if [ -z "$COLUMNS_" ]; then fail "lost $(plain "$NAME")"; fi',
  `    MINE=$(tell --query "SELECT toString(uuid) FROM system.tables WHERE database = base64Decode('$DB') AND name = base64Decode('$NAME')")`,
  `    IN=$(ask "SELECT ${quoted("base64Decode('$DB')")}")`,
  '    rows "$IN.\\`$INNER\\`" "$IN.\\`.inner_id.$MINE\\`" "$COLUMNS_"',
  '  done <<< "$LEFT"',
  '  AGAIN="${AGAIN%$\'\\n\'}"',
  '  if [ "$AGAIN" = "$LEFT" ]; then fail refused; fi',
  '  LEFT="$AGAIN"',
  'done',
  'echo FLUI_COPY_DONE=yes',
];

export const CLICKHOUSE: CopyEngine = {
  port: 9000,
  shell: 'bash',
  takesSteps: false,
  look: [...SOURCE, 'echo "FLUI_COPY_MAJOR=$VERSION"'].join('\n'),
  copy: COPY.join('\n'),
  signIn: (first) => {
    const user = first('CLICKHOUSE_USER') ?? 'default';
    const password = first('CLICKHOUSE_PASSWORD');
    return password
      ? { user, database: first('CLICKHOUSE_DB') ?? 'default', password }
      : null;
  },
  noted: [
    noteOf(
      'not_one_moment',
      `Of ClickHouse, every database is copied with its tables and views, up to ${MOST}. Each table is as it was when it was read, not all at the same moment. Users, roles and their grants are not copied: the copy is signed in to with its own.`,
    ),
  ],
};
