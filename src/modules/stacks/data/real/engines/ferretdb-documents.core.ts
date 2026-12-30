/**
 * What is behind FerretDB, read and written as documents: how a copy of it is
 * made, and what a backup of it holds. `pg_dump` leaves the tables with their
 * names out of a dump without a word.
 */

export const FLAGS = '-X -q -tA -v ON_ERROR_STOP=1 -v VERBOSITY=terse';
export const AS_TEXT = '-c documentdb_core.bsonUseEJson=on';

/**
 * 1,200,000 documents that filled 962 MB with their six indexes took seven
 * minutes, while others wrote.
 */
export const MOST_BYTES = 950 * 1024 ** 2;
export const MOST_DOCUMENTS = 1_200_000;
export const MOST = `${MOST_BYTES / 1024 ** 2} MB or ${MOST_DOCUMENTS / 1e6} million documents`;

/** Every session on the original only reads, and gives up on a lock instead of queueing for it. */
export const SOURCE = [
  'set -euo pipefail',
  'U="${POSTGRES_USER:-postgres}"',
  'D="${POSTGRES_DB:-$U}"',
  'export PGPASSWORD="${POSTGRES_PASSWORD:-}" PGCONNECT_TIMEOUT=10 PGCLIENTENCODING=UTF8',
  `export PGOPTIONS="-c default_transaction_read_only=on -c lock_timeout=10s ${AS_TEXT}"`,
  `source() { psql -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -d "$D" ${FLAGS} "$@"; }`,
  'ask() { source -c "$1"; }',
];

export const VERSION_OF_IT = `VERSION=$(ask "SELECT extversion FROM pg_extension WHERE extname = 'documentdb'")`;
/** As the server counts them for itself: near enough, and nothing is read. */
export const ESTIMATED = `DOCUMENTS=$(ask "SELECT coalesce(sum(greatest(c.reltuples, s.n_live_tup)), 0)::bigint FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid WHERE s.schemaname = 'documentdb_data' AND s.relname ~ '^documents_[0-9]+$'")`;

const WHOLE = '"cursor":{"batchSize":1000000}';

/** Its databases and what is in them, as a MongoDB client would be told. */
export const COLLECTIONS = String.raw`databases AS (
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

/**
 * One that is dropped is still in the list the transaction sees, and has no
 * documents. Whoever holds it keeps that from happening until the end, and what
 * is already gone ends the reading.
 */
const HELD = String.raw`SELECT format('LOCK TABLE documentdb_data.documents_%s IN ACCESS SHARE MODE', collection_id)
FROM documentdb_api_catalog.collections WHERE view_definition IS NULL ORDER BY collection_id
\gexec`;
/** What the server says of one that went away before it could be held. */
export const WENT_AWAY = 'documents_[0-9]+" does not exist';

/**
 * What the original writes, in one read-only transaction, so that every
 * collection is as it was at the same moment: the commands that make each of
 * them on the copy with its indexes, which can only be made with it, and then
 * its documents, one a line. These are read from the table that is held: the
 * functions of the DocumentDB API look a name up as it is by then, and one that
 * was given another name meanwhile would have none.
 */
export const TELL = String.raw`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
${HELD}
WITH ${COLLECTIONS}, indexed AS (
  SELECT db, name, (
    SELECT string_agg(i::text, ',')
    FROM json_array_elements((documentdb_api.list_indexes_cursor_first_page(db, json_build_object('listIndexes', name, 'cursor', json_build_object('batchSize', 1000000))::text::documentdb_core.bson)).cursorpage::text::json->'cursor'->'firstBatch') AS i
    WHERE i->>'name' <> '_id_'
  ) AS indexes
  FROM collections WHERE type = 'collection'
), held AS (
  SELECT database_name AS db, collection_name AS name, collection_id
  FROM documentdb_api_catalog.collections
), told AS (
  SELECT type = 'view' AS last, db, name, ARRAY[
    format('SELECT %L', format('SELECT set_config(%L, %L, false), set_config(%L, %L, false);', 'flui.db', db, 'flui.into',
      json_build_object('insert', name, 'bypassDocumentValidation', true))),
    format('SELECT %L', format('BEGIN; SELECT documentdb_api.create_collection_view(%L, %L);', db,
      '{"create":' || to_json(name) || CASE options WHEN '}' THEN '' ELSE ',' END || options)),
    CASE WHEN indexes IS NOT NULL THEN format('SELECT %L', format('SELECT documentdb_api_internal.create_indexes_non_concurrently(%L, %L);', db,
      '{"createIndexes":' || to_json(name) || ',"indexes":[' || indexes || ']}')) END,
    'SELECT ''COMMIT;''',
    CASE type WHEN 'collection' THEN format('COPY (SELECT document FROM documentdb_data.documents_%s) TO STDOUT', collection_id) END
  ] AS lines
  FROM collections LEFT JOIN indexed USING (db, name) LEFT JOIN held USING (db, name)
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
export const PREPARE = `CREATE TEMP TABLE flui_documents (d documentdb_core.bson);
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
export const IN_PARTS = String.raw`sub done { if ($n) { print "\\.\nSELECT pg_temp.flui_put();\nCOMMIT;\n"; $n = $size = 0 } }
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
export const GIVE_WAY = [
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
export const QUIET =
  '-c log_min_messages=panic -c log_min_error_statement=panic';
