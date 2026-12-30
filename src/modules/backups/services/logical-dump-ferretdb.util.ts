/**
 * What is behind FerretDB, kept as its documents and the commands that make
 * their collections again: `pg_dump` leaves out, without a word, the tables
 * where the extension keeps the names of all of them. The same is said in a copy
 * of it, by the same scripts.
 */
import {
  AS_TEXT,
  ESTIMATED,
  FLAGS,
  GIVE_WAY,
  IN_PARTS,
  MOST_BYTES,
  MOST_DOCUMENTS,
  PREPARE,
  QUIET,
  SOURCE,
  TELL,
  VERSION_OF_IT,
  WENT_AWAY,
} from '../../stacks/data/real/engines/ferretdb-documents.core';
import {
  DESCRIBE_DATABASE,
  FROM_DESCRIPTION,
  ONLY_ITS_OWN,
  PSQL,
} from './logical-dump-description.util';
import {
  DATABASES as DATABASES_OF_IT,
  USER_TABLES,
} from './logical-dump-postgres.util';
import type { PipeRead } from './logical-load.util';

const BEGINS = '-- flui: documents 1';
const ENDS = '-- flui: end';
const MAKES = 'BEGIN; SELECT documentdb_api.create_collection_view(';

/** Something in quotes, as the server writes it. */
const QUOTED = String.raw`(?:E'(?:[^'\\]++|\\.|'')*+'|'(?:[^'\\]++|'')*+')`;
const MADE = String.raw`BEGIN; SELECT documentdb_api\.create_collection_view\((${QUOTED}), (${QUOTED})\);`;

/**
 * Whether a line is one of the four a dump writes, to the letter: the client
 * that runs it would take a command of its own out of any other, and a NUL
 * would join it to the next one.
 */
const WRITTEN = String.raw`(!/\0/ && /\A(?:COMMIT;|${MADE}|SELECT documentdb_api_internal\.create_indexes_non_concurrently\(${QUOTED}, ${QUOTED}\);|SELECT set_config\('flui\.db', ${QUOTED}, false\), set_config\('flui\.into', ${QUOTED}, false\);)\n\z/)`;

/** How many collections and documents went by, said at the end too. */
const COUNTED = [
  'if (/^BSONHEX/) { $d++ }',
  `elsif ($_ eq "${ENDS}\\n") { $_ = "${ENDS} " . ($c + 0) . " " . ($d + 0) . "\\n"; open F, ">", $ENV{COUNTS}; print F ($c + 0) . " " . ($d + 0); close F }`,
  `elsif ($. > 1 && !${WRITTEN}) { die "The name of one of its databases has a line break, which a backup of FerretDB cannot hold.\\n" }`,
  `elsif (index($_, "${MAKES}") == 0) { $c++ }`,
  'print',
].join(' ');

/** What is in it as tables of its own, which no client of FerretDB ever sees. */
const BESIDES = `SELECT string_agg(translate(format('%I.%I', n.nspname, c.relname), E'\\r\\n', '  '), ', ' ORDER BY 1) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'documentdb_data') AND n.nspname !~ '^pg_(toast|temp)' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')`;

/** On the database, until all of it is in: what another load finds there is not somebody's. */
const UNFINISHED = 'flui.unfinished';
const IS_UNFINISHED = `SELECT current_setting('${UNFINISHED}', true)`;
/**
 * There as long as the mark: the collections a load may make, and how many
 * documents it put in each. Whatever else is there was written by somebody.
 */
const PUT = 'public.flui_load';
/** On the database too: the last backup that was loaded whole into it. */
const LOADED = 'flui.loaded';

const TRIES = 3;

/** The words of the server are never said: they may quote what is in a document. */
export const FERRETDB_DUMP = [
  ...SOURCE,
  VERSION_OF_IT,
  'if [ -z "$VERSION" ]; then echo "This PostgreSQL does not have the DocumentDB extension, so there are no documents to back up." >&2; exit 1; fi',
  `HALF=$(ask "${IS_UNFINISHED}")`,
  `if [ -n "$HALF" ]; then echo "A backup was being restored into this database and that did not end, so it holds only a part of it and is not backed up. If this was a rebuild, run it again: it goes on from there. If the backup was restored into a new database, restore it once more and delete this one. Copy out first what was written here since." >&2; exit 1; fi`,
  'BYTES=$(ask "SELECT pg_database_size(current_database())")',
  ESTIMATED,
  `LEFT_OUT=$(ask "${BESIDES}")`,
  USER_TABLES,
  DATABASES_OF_IT,
  'NAMES=$(databases)',
  'while IFS= read -r NAME; do',
  '  if [ -z "$NAME" ] || [ "$NAME" = "$D" ]; then continue; fi',
  '  COUNT=$(user_tables "$NAME") || COUNT=1',
  '  if [ "$COUNT" -gt 0 ]; then LEFT_OUT="${LEFT_OUT:+$LEFT_OUT, }$NAME"; fi',
  'done <<< "$NAMES"',
  'export PGAPPNAME="flui-dump-$(date +%s)-$RANDOM" COUNTS=$(mktemp)',
  'SAID=$(mktemp); WAY=$(mktemp)',
  ...GIVE_WAY,
  `tell() { source -f /dev/fd/3 2> "$SAID" 3<<'SQL'`,
  TELL.trimEnd(),
  'SQL',
  '}',
  `counted() { perl -ne "$(cat <<'PERL'`,
  COUNTED,
  'PERL',
  ')"; }',
  'WATCH=""; DONE=""',
  `trap 'kill $WATCH 2> /dev/null || true' EXIT`,
  `for TRY in $(seq ${TRIES}); do`,
  '  give_way > "$WAY" & WATCH=$!',
  `  if { echo "${BEGINS} $VERSION" && tell && echo "${ENDS}"; } | counted | gzip | /flui/rclone rcat "$FLUI_REMOTE" --s3-no-check-bucket; then DONE=yes; fi`,
  '  kill "$WATCH" 2> /dev/null || true; wait "$WATCH" 2> /dev/null || true',
  '  if [ -n "$DONE" ]; then break; fi',
  `  if ! grep -q GAVE_WAY "$WAY" && ! grep -qE 'lock timeout|${WENT_AWAY}' "$SAID"; then`,
  '    if [ -s "$SAID" ]; then echo "The database ended the reading of its documents with an error. Its log says which." >&2; fi',
  '    exit 1',
  '  fi',
  `  if [ "$TRY" -lt ${TRIES} ]; then sleep 60; fi`,
  'done',
  `if [ -z "$DONE" ]; then echo "Something kept changing a collection or an index while it was read, and this backup gave way to it ${TRIES} times instead of making it wait. Take the backup again when nothing like that is going on." >&2; exit 1; fi`,
  DESCRIBE_DATABASE,
  // Who signs in to it, with what their passwords are checked against.
  String.raw`keep_users() { USERS=$(PGOPTIONS="${ONLY_ITS_OWN}" describe_database "$D" 2> /dev/null) && [ -n "$USERS" ] && printf '%s\n' "$USERS" | /flui/rclone rcat "$FLUI_REMOTE_DATABASE" --s3-no-check-bucket; }`,
  'if ! keep_users; then echo "FLUI_DUMP_USERS=unread"; fi',
  'read -r COLLECTIONS DOCUMENTS_IN < "$COUNTS" || true',
  'echo "FLUI_DUMP_DATABASE=$D"',
  'echo "FLUI_DUMP_TABLES=$COLLECTIONS"',
  'echo "FLUI_DUMP_DOCUMENTS=$DOCUMENTS_IN"',
  'echo "FLUI_DUMP_HELD=$BYTES"',
  `if [ "$BYTES" -gt ${MOST_BYTES} ] || [ "$DOCUMENTS_IN" -gt ${MOST_DOCUMENTS} ]; then echo "FLUI_DUMP_LARGE=yes"; fi`,
  'if [ -n "$LEFT_OUT" ]; then echo "FLUI_DUMP_LEFT_OUT=$LEFT_OUT"; fi',
].join('\n');

/**
 * Its first line, then whether it is whole, before a line of it is run: each part
 * is committed by itself.
 */
const CHECKED = [
  'BEGIN { open N, ">", $ENV{LISTED} }',
  String.raw`if ($. == 1) { print; $bad = 1 if index($_, "${BEGINS} ") == 0 && !/\A${BEGINS} [\w.-]+\n\z/ }`,
  'elsif (/^BSONHEX[0-9a-fA-F]*$/) { $d++ }',
  `elsif ($_ eq "${ENDS} " . ($c + 0) . " " . ($d + 0) . "\\n") { $end = $. }`,
  `elsif (!${WRITTEN}) { $bad = 1 }`,
  `elsif (/^${MADE}/) { $c++; print N "INSERT INTO ${PUT} VALUES ($1, ($2)::json->>'create', 0);\\n" }`,
  'END { print $end && $end == $. && !$bad ? "whole " . ($c + 0) . "\\n" : "cut\\n" }',
].join(' ');

const DATABASES = `SELECT d->>'name' FROM documentdb_api.list_databases('{\\"listDatabases\\":1}') AS l(told), json_array_elements(told::text::json->'databases') AS d`;

/** How many there are, and the first of them in base64. Nothing when there is none. */
const COLLECTIONS_THERE = (which = '') =>
  `SELECT count(*) || ' ' || translate(encode(convert_to(string_agg(said, ', ' ORDER BY n) FILTER (WHERE n <= 3), 'UTF8'), 'base64'), E'\\n', '') FROM (SELECT left(database_name || '.' || collection_name, 80) AS said, row_number() OVER (ORDER BY database_name, collection_name) AS n FROM documentdb_api_catalog.collections c WHERE collection_name <> 'system.dbSentinel'${which}) x`;
const NOT_OF_THE_LOAD = ` AND NOT EXISTS (SELECT 1 FROM ${PUT} l WHERE l.db = c.database_name AND l.name = c.collection_name)`;
const THEIRS = `collection_name <> 'system.dbSentinel'${NOT_OF_THE_LOAD}`;

/** Each one it reads is held until the end of the question, and a server has room for so many. */
const AT_ONCE = 200;

/** Documents that no load put there, as far as their number tells. A line for some collections at a time. */
const MORE_THAN_PUT = `SELECT format('SELECT coalesce(sum(greatest(n, 0)), 0) FROM (%s) x', string_agg(format('SELECT count(*) - %s AS n FROM documentdb_data.documents_%s', (SELECT coalesce(sum(put), 0) FROM ${PUT} l WHERE l.db = c.database_name AND l.name = c.collection_name), collection_id), ' UNION ALL ')) FROM (SELECT *, row_number() OVER (ORDER BY collection_id) / ${AT_ONCE} AS part FROM documentdb_api_catalog.collections WHERE view_definition IS NULL) c GROUP BY part
\\gexec`;

/** One by one before their databases, which would hold every one of them until the last. Only what the load made. */
const DROP_THEM = `SELECT format('SELECT documentdb_api.drop_collection(%L, %L)', database_name, collection_name) FROM documentdb_api_catalog.collections c WHERE view_definition IS NULL AND EXISTS (SELECT 1 FROM ${PUT} l WHERE l.db = c.database_name AND l.name = c.collection_name)
\\gexec
SELECT format('SELECT documentdb_api.drop_database(%L) WHERE NOT EXISTS (SELECT 1 FROM documentdb_api_catalog.collections c WHERE database_name = %L AND ${THEIRS.replaceAll("'", "''")})', name, name) FROM (${DATABASES.replace(/\\"/g, '"')}) x(name)
\\gexec`;

/** Counts what goes in, together with it. */
const COUNTS_PUT = `ALTER FUNCTION pg_temp.flui_put() RENAME TO flui_put_in;
CREATE FUNCTION pg_temp.flui_put() RETURNS void LANGUAGE sql AS $load$
  INSERT INTO ${PUT} SELECT current_setting('flui.db'), current_setting('flui.into')::json->>'insert', count(*) FROM flui_documents;
  SELECT pg_temp.flui_put_in();
$load$;`;

/**
 * Into a server without any collection, and not of an older version. Each
 * part of it is committed by itself: until the last one is in, the database says
 * that it is not finished, and a load that fails takes back what it put there,
 * unless somebody made something of their own beside it.
 */
export const ferretdbLoad = (
  checked: PipeRead,
  run: PipeRead,
  ends: string,
  users?: PipeRead,
): string =>
  [
    'export PGCLIENTENCODING=UTF8',
    'LISTED=$(mktemp); export LISTED',
    'REF="${FLUI_DUMP_REF:-}"; REF="${REF//[^A-Za-z0-9._-]/}"',
    `stop() { echo "FLUI_LOAD_STOPPED=$1"; exit 1; }`,
    `copy() { PGOPTIONS="${QUIET} ${AS_TEXT}" psql -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -d "$D" ${FLAGS} "$@"; }`,
    `perl_of() { perl -ne "$1"; }`,
    `CHECK=$(cat <<'PERL'`,
    CHECKED,
    'PERL',
    ')',
    `PARTS=$(cat <<'PERL'`,
    IN_PARTS.trimEnd(),
    'PERL',
    ')',
    `PREPARE=$(cat <<'SQL'`,
    PREPARE.trimEnd(),
    COUNTS_PUT,
    'SQL',
    ')',
    `MORE_THAN_PUT=$(cat <<'SQL'`,
    MORE_THAN_PUT,
    'SQL',
    ')',
    `DROP_THEM=$(cat <<'SQL'`,
    DROP_THEM,
    'SQL',
    ')',
    // What is not compressed goes by as it is: a dump of before.
    `FOUND=$(gzip -cdf < ${checked.pipe} | LC_ALL=C perl_of "$CHECK" | tr -d "\\000" | LC_ALL=C cut -c 1-200) || FOUND=""`,
    checked.whole,
    `case "$FOUND" in "${BEGINS} "*) ;; PGDMP*) stop unnamed ;; *) echo FLUI_LOAD_INCOMPLETE; exit 1 ;; esac`,
    String.raw`TAIL=$(printf '%s\n' "$FOUND" | tail -n 1)`,
    'case "$TAIL" in "whole "*) ;; *) echo FLUI_LOAD_INCOMPLETE; exit 1 ;; esac',
    String.raw`VERSION=$(printf '%s\n' "$FOUND" | head -n 1 | sed 's/^.* //')`,
    `THERE=$(copy -c "SELECT extversion FROM pg_extension WHERE extname = 'documentdb'") || stop other`,
    // Between 0.106-0 and 0.107-0, and within 0.107-0, is what was tried.
    String.raw`if [ "$(printf '%s\n%s\n' "$VERSION" "$THERE" | sort -V | head -n 1)" != "$VERSION" ]; then stop "version $VERSION $THERE"; fi`,
    `databases() { copy -c "${DATABASES}"; }`,
    'emptied() {',
    `  printf '%s\\n' "$DROP_THEM" | copy -f - > /dev/null || return 1`,
    '  LEFT=$(databases) || return 1',
    '  [ -z "$LEFT" ]',
    '}',
    `there() { copy -c "${COLLECTIONS_THERE('$1')}"; }`,
    // What cannot be read is not an empty server: nothing is dropped but what a
    // load put into one it saw empty, and said so on it.
    // `take_back <whose>`: of an earlier load, or of this one.
    'take_back() {',
    `  STRANGE=$(there "${NOT_OF_THE_LOAD}") || return 1`,
    '  if [ -n "$STRANGE" ]; then return 2; fi',
    `  PARTS_OF_IT=$(printf '%s\\n' "$MORE_THAN_PUT" | copy -f -) || return 1`,
    '  MORE=0; for N in $PARTS_OF_IT; do MORE=$((MORE + N)); done',
    // Before the first of them goes: who is stopped halfway says nothing more.
    '  if [ "$MORE" != 0 ]; then echo "FLUI_LOAD_DROPPING=$MORE $1"; fi',
    `  emptied || { STRANGE=$(there "${NOT_OF_THE_LOAD}") || return 1; if [ -n "$STRANGE" ]; then return 2; fi; return 1; }`,
    '  if [ "$MORE" != 0 ]; then echo "FLUI_LOAD_DROPPED=$MORE $1"; fi',
    '}',
    // `begun <what comes first>`
    'begun() {',
    '  {',
    `    echo "BEGIN; ALTER DATABASE \\"$D\\" SET ${UNFINISHED} = 'yes'; $1 CREATE TABLE ${PUT} (db text, name text, put bigint);"`,
    '    cat "$LISTED"',
    '    echo "COMMIT;"',
    '  } | copy -f - > /dev/null 2>&1',
    '}',
    `finished() { copy -c "$1 DROP TABLE IF EXISTS ${PUT}; ALTER DATABASE \\"$D\\" RESET ${UNFINISHED}" > /dev/null 2>&1; }`,
    `MARK=$(copy -c "${IS_UNFINISHED}") || stop other`,
    `TABLE=$(copy -c "SELECT to_regclass('${PUT}')") || stop other`,
    'if [ -n "$MARK" ] && [ -n "$TABLE" ]; then',
    '  take_back earlier || if [ $? = 2 ]; then stop "mixed $STRANGE"; else stop other; fi',
    'else',
    '  HOLDS=$(databases) || stop other',
    '  if [ -n "$HOLDS" ] && [ -n "$MARK" ]; then stop unlisted; fi',
    '  if [ -n "$HOLDS" ]; then',
    `    BEFORE=$(copy -c "SELECT current_setting('${LOADED}', true)") || stop other`,
    '    if [ -z "$REF" ] || [ "$BEFORE" != "$REF" ]; then THEIRS=$(there "") || stop other; if [ -n "$BEFORE" ]; then echo "FLUI_LOAD_HOLDS=$BEFORE"; fi; stop "held${THEIRS:+ $THEIRS}"; fi',
    `    cat ${run.pipe} > /dev/null`,
    `    ${run.whole}`,
    '    echo "FLUI_LOAD_TABLES=${TAIL#whole }"',
    '    echo FLUI_LOAD_DONE',
    '    exit 0',
    '  fi',
    '  if [ -n "$TABLE" ]; then stop taken; fi',
    'fi',
    `begun "\${TABLE:+DROP TABLE ${PUT};}" || stop other`,
    `trap '{ take_back now && finished ""; } 2> /dev/null || true; ${ends}' EXIT`,
    'FAILED=""',
    '{',
    `  ANSWER=$({ printf '%s\\n' "$PREPARE"; gzip -cd | LC_ALL=C perl_of "$PARTS"; } | copy -f - 2>&1 > /dev/null) || FAILED=yes`,
    `  if [ -n "$FAILED" ]; then ${run.broke}; fi`,
    '  cat > /dev/null',
    `} < ${run.pipe}`,
    run.whole,
    'if [ -n "$FAILED" ]; then',
    '  case "$ANSWER" in',
    '    *flui_refused*) stop refused ;;',
    '    *flui_room* | *"No space left on device"* | *"could not extend"*) stop room ;;',
    '    *) stop other ;;',
    '  esac',
    'fi',
    'copy -c "ANALYZE" > /dev/null 2>&1 || true',
    ...(users
      ? [
          'users() {',
          `  export PGOPTIONS="${ONLY_ITS_OWN}" PGDATABASE="$D"`,
          // A pipe nobody opens is waited for without an end.
          '  WITHIN=$(timeout 1 true && echo "timeout 120" || true)',
          `  DESCRIPTION=$($WITHIN cat ${users.pipe}) || return 1`,
          `  for _ in 1 2 3 4 5; do if [ -e ${users.pipe}.whole ]; then break; fi; sleep 1; done`,
          `  [ -e ${users.pipe}.whole ] && read_description ${PSQL} && make_roles ${PSQL}`,
          '}',
          FROM_DESCRIPTION,
          'if ! users > /dev/null 2>&1; then echo "FLUI_LOAD_USERS=lost"; fi',
        ]
      : ['echo "FLUI_LOAD_USERS=lost"']),
    `finished "\${REF:+ALTER DATABASE \\"$D\\" SET ${LOADED} = '$REF';}"`,
    `trap '${ends}' EXIT`,
    'echo "FLUI_LOAD_TABLES=${TAIL#whole }"',
  ].join('\n');
