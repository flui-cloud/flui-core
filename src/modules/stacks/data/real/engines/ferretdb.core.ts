import { FILES } from '../../step-scripts.core';
import { CopyEngine, notOlder, waitFor } from './copy-engine.core';
import { noteOf } from '../../../core/copy-notes.core';
import {
  AS_TEXT,
  COLLECTIONS,
  ESTIMATED,
  FLAGS,
  GIVE_WAY,
  IN_PARTS,
  MOST,
  MOST_BYTES,
  MOST_DOCUMENTS,
  PREPARE,
  QUIET,
  SOURCE,
  TELL,
  VERSION_OF_IT,
  WENT_AWAY,
} from './ferretdb-documents.core';

const FACTS = [
  'SAID=$(ask "SELECT 1" 2>&1) || case "$SAID" in *"authentication failed"*) refuse password ;; *) exit 1 ;; esac',
  VERSION_OF_IT,
  'if [ -z "$VERSION" ]; then refuse "unsupported A PostgreSQL without the DocumentDB extension"; fi',
  'BYTES=$(ask "SELECT pg_database_size(current_database())")',
  ESTIMATED,
  `TABLES=$(source << 'SQL'`,
  `WITH ${COLLECTIONS} SELECT count(*) FROM collections WHERE type = 'collection';`,
  'SQL',
  ')',
  'echo "FLUI_COPY_DATABASE=$D"',
  'echo "FLUI_COPY_TABLES=$TABLES"',
  'echo "FLUI_COPY_BYTES=$BYTES"',
  `if [ "$BYTES" -gt ${MOST_BYTES} ] || [ "$DOCUMENTS" -gt ${MOST_DOCUMENTS} ]; then refuse "big ${MOST}"; fi`,
];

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
  // The last documents go in when something follows them, which only a whole reading has.
  `ANSWER=$({ cat ${FILES}/prepare; { source -f ${FILES}/tell 2> /tmp/flui-said-from && echo "SELECT 1;"; } | perl -ne "$(cat ${FILES}/in-parts)"; } | copy -f - 2>&1 > /dev/null) || {`,
  '  case "$ANSWER" in',
  '    *flui_refused*) fail refused ;;',
  '    *flui_room* | *"No space left on device"* | *"could not extend"*) refuse room ;;',
  '  esac',
  '  ask "SELECT 1" > /dev/null 2>&1 && copy -c "SELECT 1" > /dev/null 2>&1 || fail gone',
  // What ends halfway there is an error here too.
  '  if grep -q "lock timeout" /tmp/flui-said-from; then fail locked; fi',
  `  if grep -qE '${WENT_AWAY}' /tmp/flui-said-from; then fail removed; fi`,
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
