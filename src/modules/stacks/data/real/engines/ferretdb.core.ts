import { FILES } from '../../step-scripts.core';
import { CopyEngine, notOlder, waitFor } from './copy-engine.core';
import { noteOf } from '../../../core/copy-notes.core';

const FLAGS = '-X -q -tA -v ON_ERROR_STOP=1 -v VERBOSITY=terse';
const AS_TEXT = '-c documentdb_core.bsonUseEJson=on';

/**
 * 1,200,000 documents that filled 962 MB with their six indexes took seven
 * minutes, while others wrote.
 */
const MOST_BYTES = 950 * 1024 ** 2;
const MOST_DOCUMENTS = 1_200_000;
const MOST = `${MOST_BYTES / 1024 ** 2} MB or ${MOST_DOCUMENTS / 1e6} million documents`;

/** Every session on the original only reads, and gives up on a lock instead of queueing for it. */
const SOURCE = [
  'set -euo pipefail',
  'U="${POSTGRES_USER:-postgres}"',
  'D="${POSTGRES_DB:-$U}"',
  'export PGPASSWORD="${POSTGRES_PASSWORD:-}" PGCONNECT_TIMEOUT=10',
  `export PGOPTIONS="-c default_transaction_read_only=on -c lock_timeout=10s ${AS_TEXT}"`,
  `source() { psql -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -d "$D" ${FLAGS} "$@"; }`,
  'ask() { source -c "$1"; }',
];

const WHOLE = '"cursor":{"batchSize":1000000}';

/** Its databases and what is in them, as a MongoDB client would be told. */
const COLLECTIONS = String.raw`databases AS (
  SELECT d->>'name' AS db
  FROM documentdb_api.list_databases('{"listDatabases":1}') AS l(told),
    json_array_elements(told::text::json->'databases') AS d
), listed AS (
  SELECT db, (documentdb_api.list_collections_cursor_first_page(db, '{"listCollections":1,${WHOLE}}')).cursorpage::text::json->'cursor' AS told
  FROM databases
), collections AS (
  SELECT db, c->>'name' AS name, c->>'type' AS type,
    regexp_replace(c->>'options', '^{\s*', '') AS options
  FROM listed, json_array_elements(told->'firstBatch') AS c
  WHERE c->>'name' NOT LIKE 'system.%'
)`;

const FACTS = [
  'SAID=$(ask "SELECT 1" 2>&1) || case "$SAID" in *"authentication failed"*) refuse password ;; *) exit 1 ;; esac',
  `VERSION=$(ask "SELECT extversion FROM pg_extension WHERE extname = 'documentdb'")`,
  'if [ -z "$VERSION" ]; then refuse "unsupported A PostgreSQL without the DocumentDB extension"; fi',
  'BYTES=$(ask "SELECT pg_database_size(current_database())")',
  // As the server counts them for itself: near enough, and nothing is read.
  `DOCUMENTS=$(ask "SELECT coalesce(sum(greatest(c.reltuples, s.n_live_tup)), 0)::bigint FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid WHERE s.schemaname = 'documentdb_data' AND s.relname ~ '^documents_[0-9]+$'")`,
  `TABLES=$(source << 'SQL'`,
  `WITH ${COLLECTIONS} SELECT count(*) FROM collections WHERE type = 'collection';`,
  'SQL',
  ')',
  'echo "FLUI_COPY_DATABASE=$D"',
  'echo "FLUI_COPY_TABLES=$TABLES"',
  'echo "FLUI_COPY_BYTES=$BYTES"',
  `if [ "$BYTES" -gt ${MOST_BYTES} ] || [ "$DOCUMENTS" -gt ${MOST_DOCUMENTS} ]; then refuse "big ${MOST}"; fi`,
];

/**
 * What the original writes, in one read-only transaction, so that every
 * collection is as it was at the same moment: the commands that make each of
 * them on the copy with its indexes, which can only be made with it, and then
 * its documents, one a line. It is asked through the
 * functions of the DocumentDB API, never through the tables behind them.
 */
const TELL = String.raw`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
WITH ${COLLECTIONS}, indexed AS (
  SELECT db, name, (
    SELECT string_agg(i::text, ',')
    FROM json_array_elements((documentdb_api.list_indexes_cursor_first_page(db, json_build_object('listIndexes', name, 'cursor', json_build_object('batchSize', 1000000))::text::documentdb_core.bson)).cursorpage::text::json->'cursor'->'firstBatch') AS i
    WHERE i->>'name' <> '_id_'
  ) AS indexes
  FROM collections WHERE type = 'collection'
), told AS (
  SELECT type = 'view' AS last, db, name, ARRAY[
    format('SELECT %L', format('SELECT set_config(%L, %L, false), set_config(%L, %L, false);', 'flui.db', db, 'flui.into',
      json_build_object('insert', name, 'bypassDocumentValidation', true))),
    format('SELECT %L', format('BEGIN; SELECT documentdb_api.create_collection_view(%L, %L);', db,
      '{"create":' || to_json(name) || CASE options WHEN '}' THEN '' ELSE ',' END || options)),
    CASE WHEN indexes IS NOT NULL THEN format('SELECT %L', format('SELECT documentdb_api_internal.create_indexes_non_concurrently(%L, %L);', db,
      '{"createIndexes":' || to_json(name) || ',"indexes":[' || indexes || ']}')) END,
    'SELECT ''COMMIT;''',
    CASE type WHEN 'collection' THEN format('COPY (SELECT document FROM documentdb_api.collection(%L, %L)) TO STDOUT', db, name) END
  ] AS lines
  FROM collections LEFT JOIN indexed USING (db, name)
)
SELECT line FROM (
  SELECT 'SET LOCAL documentdb_core.bsonUseEJson = off' AS line, false AS last, '' AS db, '' AS name, 0 AS n
  UNION ALL
  SELECT line, last, db, name, n FROM told, unnest(lines) WITH ORDINALITY AS l(line, n) WHERE line IS NOT NULL
) AS all_of_it ORDER BY last, db, name, n
\gexec
COMMIT;
`;

/** On the copy. A document it does not accept ends it. */
const PREPARE = `CREATE TEMP TABLE flui_documents (d documentdb_core.bson);
CREATE FUNCTION pg_temp.flui_put() RETURNS void LANGUAGE plpgsql AS $put$
DECLARE accepted boolean; told text;
BEGIN
  SELECT p_success, p_result::text INTO accepted, told FROM documentdb_api.insert(
    current_setting('flui.db'), current_setting('flui.into')::documentdb_core.bson,
    (SELECT string_agg(d::bytea, ''::bytea ORDER BY ctid) FROM flui_documents)::documentdb_core.bsonsequence);
  IF accepted IS NOT TRUE THEN
    RAISE EXCEPTION '%', CASE WHEN told ~* 'no space left|could not (extend|write)|disk full' THEN 'flui_room' ELSE 'flui_refused' END;
  END IF;
  TRUNCATE flui_documents;
END $put$;
`;

/**
 * Each part is a transaction of its own: the extension lets go of the memory
 * of a document only when its transaction ends. What is cut short is left out.
 */
const IN_PARTS = String.raw`sub done { if ($n) { print "\\.\nSELECT pg_temp.flui_put();\nCOMMIT;\n"; $n = $size = 0 } }
if (/^BSONHEX/) {
  done() if $size + length > 32e6;
  print "BEGIN;\nCOPY flui_documents FROM stdin;\n" unless $n;
  print; $n++; $size += length;
  done() if $n >= 1000;
} else { done(); print }
`;

/**
 * Something that wants to change a collection waits for whoever reads it, and
 * from then on everybody else waits behind it. The copy gives way instead.
 */
const GIVE_WAY = [
  'give_way() {',
  '  WAITED=0',
  '  while sleep 5; do',
  `    N=$(PGAPPNAME=flui-copy-watch ask "SELECT count(*) FROM pg_stat_activity a WHERE EXISTS (SELECT 1 FROM pg_stat_activity d WHERE d.application_name = '$PGAPPNAME' AND d.pid = ANY (pg_blocking_pids(a.pid)))") || continue`,
  '    if [ "$N" -gt 0 ]; then WAITED=$((WAITED + 1)); else WAITED=0; fi',
  '    if [ "$WAITED" -ge 2 ]; then',
  '      echo "FLUI_COPY_GAVE_WAY=yes"',
  `      PGAPPNAME=flui-copy-watch ask "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '$PGAPPNAME'" > /dev/null`,
  '      return',
  '    fi',
  '  done',
  '}',
];

/** The copy writes nothing down of a document it does not accept: what a server writes is collected too. */
const QUIET = '-c log_min_messages=panic -c log_min_error_statement=panic';

const COPY = [
  ...SOURCE,
  ...FACTS,
  `copy() ( export PGOPTIONS="${QUIET} ${AS_TEXT}" PGPASSWORD="$(cat ${FILES}/to.password)" PGAPPNAME=flui-copy; psql -h "$FLUI_TO_HOST" -p "$FLUI_TO_PORT" -U "$FLUI_TO_USER" -d "$FLUI_TO_DB" ${FLAGS} "$@" )`,
  ...waitFor('copy -c "SELECT documentdb_api.binary_version()"'),
  'if [ "$BYTES" -gt "$FLUI_MOST_BYTES" ]; then refuse room; fi',
  `COPY_VERSION=$(copy -c "SELECT extversion FROM pg_extension WHERE extname = 'documentdb'")`,
  notOlder('VERSION', 'COPY_VERSION'),
  'export PGAPPNAME="flui-copy-$FLUI_COPY_ID"',
  ...GIVE_WAY,
  'give_way &',
  'WATCH=$!',
  `trap 'kill "$WATCH" 2> /dev/null || true' EXIT`,
  `ANSWER=$({ cat ${FILES}/prepare; source -f ${FILES}/tell 2> /tmp/flui-said-from | perl -ne "$(cat ${FILES}/in-parts)"; } | copy -f - 2>&1 > /dev/null) || {`,
  '  case "$ANSWER" in',
  '    *flui_refused*) fail refused ;;',
  '    *flui_room* | *"No space left on device"* | *"could not extend"*) refuse room ;;',
  '  esac',
  '  ask "SELECT 1" > /dev/null 2>&1 && copy -c "SELECT 1" > /dev/null 2>&1 || fail gone',
  // What ends halfway there is an error here too.
  '  if grep -q "lock timeout" /tmp/flui-said-from; then fail locked; fi',
  '  if grep -qE "(ERROR|FATAL|PANIC): |closed the connection" /tmp/flui-said-from; then fail source; fi',
  '  if [ -n "$ANSWER" ]; then fail other; fi',
  '  fail source',
  '}',
  'copy -c "ANALYZE" > /dev/null 2>&1 || true',
  'echo FLUI_COPY_DONE=yes',
];

/** The database behind FerretDB. It is read and written as documents: its tables are another matter. */
export const FERRETDB: CopyEngine = {
  port: 5432,
  shell: 'bash',
  takesSteps: true,
  look: [...SOURCE, ...FACTS, 'echo "FLUI_COPY_MAJOR=$VERSION"'].join('\n'),
  copy: COPY.join('\n'),
  files: { prepare: PREPARE, tell: TELL, 'in-parts': IN_PARTS },
  signIn: (first) => {
    const user = first('POSTGRES_USER') ?? 'postgres';
    const password = first('POSTGRES_PASSWORD');
    return password
      ? { user, database: first('POSTGRES_DB') ?? user, password }
      : null;
  },
  noted: [
    noteOf(
      'what_is_copied',
      `Its databases, collections, documents and indexes are copied, up to ${MOST}. The users somebody made in it are not: the copy is signed in to with its own.`,
    ),
    noteOf(
      'original_slowed',
      'All of it is read as it was at one moment. Until that is over, which can take up to 30 minutes, the original keeps the old versions of what is changed or deleted in it, so it can grow for a while.',
    ),
  ],
};
