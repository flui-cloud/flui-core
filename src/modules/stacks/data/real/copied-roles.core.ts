import { FROM_DESCRIPTION } from '../../../backups/services/logical-dump-description.util';
import { LOAD_AS_OWNERS } from '../../../backups/services/logical-load-owners.util';
import { POOLER_ROLE } from '../../../applications/utils/db-pooler.core';
import { FILES } from '../step-scripts.core';
import { FORGET_LATER } from './later-settings.core';

/**
 * The settings a copy takes. None of them can hold words of anybody's: every
 * other may be a key of the application, or say who somebody is.
 */
const TAKEN = [
  'search_path',
  'timezone',
  'datestyle',
  'intervalstyle',
  'bytea_output',
  'extra_float_digits',
  'default_text_search_config',
  'client_encoding',
  'lc_monetary',
  'lc_numeric',
  'lc_time',
  'xmlbinary',
  'xmloption',
  'array_nulls',
  'standard_conforming_strings',
  'escape_string_warning',
  'row_security',
  'default_transaction_isolation',
  'default_transaction_read_only',
  'default_transaction_deferrable',
  'synchronous_commit',
  'statement_timeout',
  'lock_timeout',
  'transaction_timeout',
  'idle_in_transaction_session_timeout',
  'idle_session_timeout',
  'work_mem',
  'maintenance_work_mem',
  'temp_buffers',
  'effective_cache_size',
  'plan_cache_mode',
  'jit',
  'random_page_cost',
  'seq_page_cost',
  'default_statistics_target',
  'from_collapse_limit',
  'join_collapse_limit',
  'max_parallel_workers_per_gather',
  'enable_bitmapscan',
  'enable_hashagg',
  'enable_hashjoin',
  'enable_indexonlyscan',
  'enable_indexscan',
  'enable_material',
  'enable_mergejoin',
  'enable_nestloop',
  'enable_seqscan',
  'enable_sort',
];

/** How the one who stands in for another is told apart, so that nobody else goes with it. */
export const STANDS_IN = 'flui: while it loads';
/** Keeps the name of whoever had it already, while the user of the copy has it. */
const ASIDE = 'flui_aside';

/** `<name> <a name>`: run with it, and with what the password is checked against under it. */
const underAName = (name: string, lines: string[]) => [
  `${name}() {`,
  `  printf '%s%s' "$(cat ${FILES}/to.password)" "$1" | md5sum | tr -dc '0-9a-f' | tell "$FLUI_TO_DB" -v as="$1" -v was="$AS" -f /dev/fd/3 3<<'PSQL' || return 1`,
  String.raw`\set sum ` + '`cat`',
  'BEGIN;',
  ...lines,
  'COMMIT;',
  'PSQL',
  '}',
];
/**
 * As `ALTER ROLE` does, which nobody may ask for of who they are signed in as,
 * and with the password still good: the old kind is checked together with the name.
 */
const IS_NAMED =
  "UPDATE pg_authid SET rolname = :'as', rolpassword = CASE WHEN rolpassword LIKE 'md5%' THEN 'md5' || :'sum' ELSE rolpassword END WHERE rolname = current_user;";

/**
 * The roles a database needs besides its user, brought into the server of a
 * copy. Expects `tell <database> <psql options>` there, signed in as `$AS`, what
 * `describe_database` wrote in `$DESCRIPTION`, and in `$INTO` the database of
 * the copy, which may have another name than the one that was described.
 */
export const COPIED_ROLES = [
  FROM_DESCRIPTION,
  LOAD_AS_OWNERS,
  ...FORGET_LATER,
  // Passwords of the source never leave it, not even as what they are checked
  // against. A quote with nothing before it is never inside a name or a value.
  'without_passwords() {',
  '  case "$DESCRIPTION" in',
  String.raw`    '-- flui database: '*) DESCRIPTION=$(printf '%s' "$DESCRIPTION" | sed -E "s/ PASSWORD '(SCRAM-SHA-256|md5)[^']*'/ PASSWORD 'md5'/g") ;;`,
  '  esac',
  '  read_description tell "$FLUI_TO_DB" || return 1',
  String.raw`  DESCRIPTION=$(printf '%s' "$DESCRIPTION" | sed -E 's/"password": "(SCRAM-SHA-256|md5)[^"\\]*"/"password": true/g')`,
  String.raw`  ! printf '%s' "$DESCRIPTION" | grep -qE '(^|[^\\])"password": "'`,
  '}',
  ...underAName('is_named', [
    `UPDATE pg_authid SET rolname = '${ASIDE}' WHERE rolname = :'as' AND rolname <> current_user;`,
    IS_NAMED,
  ]),
  ...underAName('is_named_again', [
    "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = left(:'as', 50) || '_original') AS taken \\gset",
    "UPDATE pg_authid SET rolname = left(:'as', 50) || '_original' || CASE WHEN :'taken' THEN '_' || oid ELSE '' END WHERE rolname = :'as' AND rolname <> current_user RETURNING rolname;",
    IS_NAMED,
    `UPDATE pg_authid SET rolname = :'was' WHERE rolname = '${ASIDE}';`,
  ]),
  // `named_again`: as the application signs in to the copy. A role of the
  // original with that very name stays, under the one that goes to `$KEPT`.
  'KEPT=""',
  'named_again() {',
  '  if [ "$AS" = "$FLUI_TO_USER" ]; then return; fi',
  '  KEPT=$(is_named_again "$FLUI_TO_USER") || return 1',
  '  AS="$FLUI_TO_USER"',
  '}',
  'named_at_last() { { rows_gone; named_again; leave; } > /dev/null 2>&1 || true; }',
  // `goes_by <the user of the source>`: as long as all of it comes in, so that
  // what is of that one, or for it, becomes of the user of the copy.
  'goes_by() {',
  '  if [ "$1" = "$AS" ]; then return; fi',
  '  is_named "$1" > /dev/null || return 1',
  '  AS="$1"',
  '}',
  // `reach <the user of the source>`: a job that was killed may have left that
  // name, or no database but the one that was to take its place. Not when
  // somebody has the right name: it would be another user.
  'reach() {',
  '  AS="$FLUI_TO_USER"; there "$FLUI_TO_DB"',
  '  if tell "$FLUI_TO_DB" -c "SELECT 1"; then return; fi',
  '  AS="$1"; there "$FLUI_TO_DB"',
  `  tell "$FLUI_TO_DB" -v as="$FLUI_TO_USER" -f /dev/fd/3 3<<'PSQL'`,
  "SELECT 1 / (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'as'))::int;",
  'PSQL',
  '}',
  // `take_roles <the user of the source> <who its server was made with, when it
  // does not say it>`.
  'take_roles() {',
  '  without_passwords || return 1',
  '  goes_by "$1" || return 1',
  '  stand_in tell "$FLUI_TO_DB" -v other="${2:-}" > /dev/null || return 1',
  '  make_roles tell "$FLUI_TO_DB" > /dev/null || return 1',
  '  forget_defaults tell "$FLUI_TO_DB" > /dev/null',
  '}',
  // Nothing says what is of the one a server was made with, so it is there while it loads.
  'stand_in() {',
  `  told "$@" 3<<'PSQL'`,
  String.raw`\set d ` + '`cat`',
  `SELECT format(does, n) FROM (SELECT coalesce(:'d'::jsonb->>'first', nullif(:'other', '')) AS n) x, unnest(ARRAY['CREATE ROLE %I', 'COMMENT ON ROLE %I IS ''${STANDS_IN}''']) does`,
  'WHERE n IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = n)',
  String.raw`\gexec`,
  'PSQL',
  '}',
  // `there <database>`: where a load goes, and it is there again.
  'there() {',
  `  L_HOST="$FLUI_TO_HOST"; L_PORT="$FLUI_TO_PORT"; L_DB="$1"; L_USER="$AS"; L_PASSWORD="$(cat ${FILES}/to.password)"`,
  '  there_again "$1"',
  '}',
  // `load_there`: the dump it is given, into `$INTO`.
  'load_there() {',
  '  there "$INTO"',
  '  L_MORE="--no-publications --no-subscriptions"; CLOSED=yes',
  '  load_as_owners',
  '}',
  // Why it did not go in, when that is known.
  'say_why_not() {',
  '  if [ -n "$OWED" ]; then refuse "rows $OWED"; fi',
  '  if [ -n "$MANY" ]; then refuse "owners $MANY"; fi',
  '  say ROWS_OF "$ROWS_OF"',
  '}',
  // `settle_roles`: once the data is in.
  'settle_roles() {',
  '  LEFT_VIEWS=$(compute_views tell "$INTO")',
  '  set_access tell "$INTO" > /dev/null',
  '}',
  'take_settings() {',
  // Only kept for now: a step may be a command of the application.
  '  forget_later tell "$INTO" > /dev/null',
  `  LEFT_SETTINGS=$(make_settings tell "$INTO" -v only='${TAKEN.join(' ')}' -v later="flui_later_$FLUI_COPY_ID")`,
  '  LATER=$(has_later tell "$INTO")',
  '}',
  // After the names are what they stay.
  'say_no_password() {',
  `  told tell "$INTO" -v as="$FLUI_TO_USER" -v kept="$KEPT" 3<<'PSQL'`,
  String.raw`\set d ` + '`cat`',
  "SELECT string_agg('\"' || translate(n, E'\\r\\n', '  ') || '\"', ', ' ORDER BY n) FROM (",
  "  SELECT CASE WHEN r->>'name' = :'as' AND :'kept' <> '' THEN :'kept' ELSE r->>'name' END AS n",
  "  FROM jsonb_array_elements(:'d'::jsonb->'roles') r WHERE (r->>'login')::boolean AND r->'password' = 'true') x",
  `WHERE n <> '${POOLER_ROLE}' AND EXISTS (SELECT 1 FROM pg_authid WHERE rolname = n AND rolpassword IS NULL);`,
  'PSQL',
  '}',
  // `say <what> <names>`, when there are any.
  'say() { if [ -n "$2" ]; then echo "FLUI_COPY_$1=$2"; fi; }',
  'say_roles() {',
  '  say VIEWS "$LEFT_VIEWS"',
  '  say SETTINGS "$LEFT_SETTINGS"',
  '  say LATER "$LATER"',
  `  say RENAMED "$(printf '%s' "$KEPT" | tr '\\r\\n' '  ')"`,
  '  say NO_PASSWORD "$(say_no_password)"',
  '}',
].join('\n');
