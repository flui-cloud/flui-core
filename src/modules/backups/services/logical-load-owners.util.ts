import { ONLY_ITS_OWN, PUTS_ROWS } from './logical-dump-description.util';

/**
 * How a dump goes in when others than the user of the server own something in
 * it. What a row has to pass, a CHECK or a generated column, is code of the one
 * who owns the table, and it runs as whoever puts the row there: each row goes
 * in through an access with the rights of its owner and no other. A session
 * that only pretends to be the owner is no such thing, as code can end that.
 *
 * Every script here ends up in a Job's `command`, where `$$` is folded into
 * `$`: dollar quoting has to carry a tag.
 */

/** Each is a connection, and a program that reads the whole dump. */
const MOST_OWNERS = 40;
const FREE =
  '-c default_transaction_read_only=off -c statement_timeout=0 -c lock_timeout=0 -c idle_in_transaction_session_timeout=0';
/** A row that does not fit is in what the server writes down of it, and a password in what makes a role. */
const NOTHING_WRITTEN =
  '-c log_min_messages=panic -c log_min_error_statement=panic';

/** Takes what the client writes from where nothing in it can be a command of `psql`. */
export const asked = (
  name: string,
  options: string,
  sql: string[],
): string[] => [
  `${name}() {`,
  `  PGCLIENTENCODING="\${IN:-UTF8}" hands psql -X -q -tA -v ON_ERROR_STOP=1 -v VERBOSITY=terse ${options} -f /dev/fd/3 3<<'PSQL'`,
  ...sql,
  'PSQL',
  '}',
];

const ONE_LINE = (name: string) => `translate(${name}, E'\\r\\n', '  ')`;
const BROUGHT = (catalog: string, oid: string) =>
  `EXISTS (SELECT 1 FROM pg_depend e WHERE e.classid = '${catalog}'::regclass AND e.objid = ${oid} AND e.deptype = 'e')`;

/**
 * `share <tag>`, given a password and a part of the contents: which of its
 * lines are for whom, `<line> <number>`, after how many they are. Those of a
 * superuser are for the user of the server and not said. An owner that may not
 * even name its table is stood in for by one who may do nothing but fill it,
 * and that one runs no code. When there is some, or nobody can say whose it is,
 * `!` and what they are when `refuses` is `yes`, and else a `?` line for each.
 */
const SHARE = [
  String.raw`\set d ` + '`cat`',
  'SET client_min_messages = error;',
  'BEGIN;',
  String.raw`CREATE TEMP TABLE entry AS SELECT i - 1 AS i, m[1] AS kind, m[2] AS label FROM unnest(string_to_array(:'d', E'\n')) WITH ORDINALITY l(t, i), LATERAL regexp_match(t, '^[0-9]+; [0-9]+ [0-9]+ (TABLE DATA|CHECK CONSTRAINT|FK CONSTRAINT) (.*)$') m WHERE i > 1 AND m IS NOT NULL;`,
  // The rows a key is checked with go through the casts of whoever made one.
  `DELETE FROM entry WHERE kind = 'FK CONSTRAINT' AND NOT EXISTS (SELECT 1 FROM pg_cast c WHERE c.oid >= 16384 AND c.castfunc <> 0 AND NOT ${BROUGHT('pg_cast', 'c.oid')});`,
  `CREATE TEMP TABLE owned AS SELECT c.oid, c.relnamespace, false AS is_domain, CASE WHEN r.rolsuper THEN 0 ELSE c.relowner::bigint END AS owner, ${ONE_LINE("concat(n.nspname, ' ', c.relname, ' ')")} AS called, ${ONE_LINE('r.rolname')} AS by,`,
  `    ${BROUGHT('pg_class', 'c.oid')} AS brought, has_schema_privilege(c.relowner, c.relnamespace, 'USAGE') AS reaches,`,
  "    c.relispartition OR EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'c') OR EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid WHERE a.attrelid = c.oid AND a.attnum > 0 AND (a.attgenerated <> '' OR t.oid >= 16384 AND t.typtype <> 'e')) AS runs",
  "  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_roles r ON r.oid = c.relowner WHERE c.relkind IN ('r', 'p', 'f')",
  // One that is made to pass a check later on asks every row of its tables.
  `  UNION ALL SELECT t.oid, t.typnamespace, true, CASE WHEN r.rolsuper THEN 0 ELSE t.typowner::bigint END, ${ONE_LINE("concat(n.nspname, ' ', t.typname, ' ')")}, ${ONE_LINE('r.rolname')}, ${BROUGHT('pg_type', 't.oid')}, has_schema_privilege(t.typowner, t.typnamespace, 'USAGE'), true`,
  "  FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace JOIN pg_roles r ON r.oid = t.typowner WHERE t.typtype = 'd';",
  'CREATE TEMP TABLE pair AS',
  "  SELECT e.*, o.* FROM entry e JOIN owned o ON e.label = o.called || o.by WHERE e.kind = 'TABLE DATA' AND NOT o.is_domain",
  "  UNION ALL SELECT e.*, o.* FROM entry e JOIN owned o ON o.brought AND left(e.label, length(o.called)) = o.called AND e.label <> o.called || o.by WHERE e.kind = 'TABLE DATA' AND NOT o.is_domain",
  "  UNION ALL SELECT e.*, o.* FROM entry e JOIN owned o ON left(e.label, length(o.called)) = o.called AND right(e.label, length(o.by) + 1) = ' ' || o.by WHERE e.kind = 'CHECK CONSTRAINT' OR e.kind = 'FK CONSTRAINT' AND NOT o.is_domain;",
  // Whose it is has to be certain: a name may read as another one with its owner.
  'CREATE TEMP TABLE owed AS SELECT e.i, e.label FROM entry e LEFT JOIN pair p USING (i) GROUP BY e.i, e.kind, e.label',
  "  HAVING count(DISTINCT p.owner) <> 1 OR bool_or(p.owner <> 0 AND NOT p.reaches AND (p.runs OR e.kind <> 'TABLE DATA'));",
  "SELECT concat('!', string_agg(label, ', ' ORDER BY i)) AS owed, count(*) > 0 AND :'refuses' = 'yes' AS is_owed FROM (SELECT * FROM owed ORDER BY i LIMIT 5) x \\gset",
  String.raw`\if :is_owed`,
  "SELECT :'owed';",
  String.raw`\quit`,
  String.raw`\endif`,
  'DELETE FROM pair USING owed WHERE pair.i = owed.i;',
  'CREATE TEMP TABLE given AS SELECT i, oid, relnamespace, is_domain, CASE WHEN reaches THEN owner ELSE -1 END AS owner, dense_rank() OVER (ORDER BY CASE WHEN reaches THEN owner ELSE -1 END DESC) AS k FROM pair WHERE owner <> 0;',
  'SELECT count(DISTINCT k) AS n FROM given \\gset',
  `SELECT :n > least(${MOST_OWNERS}, current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int - 5 - (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend')) AS many \\gset`,
  String.raw`\if :many`,
  "SELECT '#' || :n;",
  String.raw`\quit`,
  String.raw`\endif`,
  "SELECT set_config('flui.p', split_part(:'d', E'\\n', 1), true), set_config('flui.tag', :'tag', true) \\gset",
  "DO $flui$ DECLARE x record; g record; who text; BEGIN FOR x IN SELECT DISTINCT k, owner FROM given LOOP who := 'flui_rows_' || current_setting('flui.tag') || '_' || x.k;",
  "  EXECUTE format('CREATE ROLE %I LOGIN CONNECTION LIMIT 1 PASSWORD %L VALID UNTIL %L', who, current_setting('flui.p'), clock_timestamp() + interval '5 minutes');",
  `  EXECUTE format('COMMENT ON ROLE %I IS %L', who, '${PUTS_ROWS}');`,
  "  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), who);",
  "  FOR g IN SELECT s.name, s.value FROM (VALUES ('log_min_messages', 'panic'), ('log_min_error_statement', 'panic'), ('log_statement', 'none'), ('log_min_duration_statement', '-1'), ('idle_session_timeout', '0')) s(name, value) JOIN pg_settings USING (name) LOOP",
  "    EXECUTE format('ALTER ROLE %I SET %I TO %L', who, g.name, g.value); END LOOP;",
  '  IF x.owner > 0 THEN',
  "    EXECUTE format('GRANT %I TO %I', pg_get_userbyid(x.owner::oid), who);",
  "    EXECUTE format('ALTER ROLE %I SET role TO %L', who, pg_get_userbyid(x.owner::oid));",
  '  ELSE FOR g IN SELECT DISTINCT oid::regclass AS t, relnamespace::regnamespace AS s FROM given WHERE k = x.k LOOP',
  "    EXECUTE format('GRANT USAGE ON SCHEMA %s TO %I', g.s, who);",
  "    EXECUTE format('GRANT INSERT ON %s TO %I', g.t, who); END LOOP;",
  '  END IF;',
  'END LOOP; END $flui$;',
  'SELECT :n;',
  "SELECT concat(i, ' ', k) FROM given;",
  "SELECT concat('? ', label) FROM owed ORDER BY i;",
  // Its owner may have taken it from itself.
  "CREATE TEMP TABLE lent AS SELECT DISTINCT oid, owner FROM given WHERE owner > 0 AND NOT is_domain AND NOT has_table_privilege(owner::oid, oid, 'INSERT');",
  "SELECT format('GRANT INSERT ON %s TO %I', oid::regclass, pg_get_userbyid(owner::oid)) FROM lent",
  String.raw`\gexec`,
  "SELECT concat('+ ', oid, ' ', owner) FROM lent;",
  'COMMIT;',
];

/**
 * Nobody signs in with one again, whatever becomes of the rest. Those that do
 * not are for what a dump grants them, and only go when all of it is in.
 */
const ROWS_GONE = [
  'SET client_min_messages = error;',
  `CREATE TEMP TABLE gone AS SELECT oid, rolname FROM pg_roles WHERE shobj_description(oid, 'pg_authid') = '${PUTS_ROWS}' AND (rolcanlogin OR :'whom' = 'all');`,
  ...[
    'ALTER ROLE %1$I NOLOGIN PASSWORD NULL',
    'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = %1$L',
    'DROP OWNED BY %1$I CASCADE',
    'DROP ROLE %1$I',
  ].flatMap((sql) => [
    // One that another database has something for goes from there.
    `SELECT format($f$${sql}$f$, rolname) FROM gone${sql.startsWith('DROP ROLE') ? " WHERE NOT EXISTS (SELECT 1 FROM pg_shdepend s JOIN pg_database d ON d.oid = s.dbid WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = gone.oid AND d.datname <> current_database())" : ''}`,
    String.raw`\gexec`,
  ]),
];

/**
 * What a domain accepts is asked by whatever makes a table or an aggregate with
 * a value of it, as whoever makes them. Kept aside until all is in: the values
 * passed it in the original.
 */
const HOLD_DOMAINS = [
  `CREATE TEMP TABLE held AS SELECT c.oid, c.contypid::regtype::text AS d, c.conname AS n, pg_get_constraintdef(c.oid) AS def, obj_description(c.oid, 'pg_constraint') AS said FROM pg_constraint c WHERE c.contypid >= 16384 AND c.contype = 'c' AND NOT ${BROUGHT('pg_type', 'c.contypid')};`,
  "SELECT coalesce(jsonb_agg(to_jsonb(held)), '[]') FROM held;",
  "SELECT format('ALTER DOMAIN %s DROP CONSTRAINT %I', d, n) FROM held",
  String.raw`\gexec`,
];
const DOMAINS_BACK = [
  String.raw`\set d ` + '`cat`',
  'BEGIN;',
  "CREATE TEMP TABLE held AS SELECT x.* FROM unnest(string_to_array(:'d', chr(10))) l, jsonb_to_recordset(l::jsonb) x(oid oid, d text, n name, def text, said text);",
  "SELECT format(does, d, n, def, said) FROM held, unnest(ARRAY['ALTER DOMAIN %1$s ADD CONSTRAINT %2$I %3$s NOT VALID', 'COMMENT ON CONSTRAINT %2$I ON DOMAIN %1$s IS %4$L']) WITH ORDINALITY x(does, i) WHERE i = 1 OR said IS NOT NULL ORDER BY held.oid, i",
  String.raw`\gexec`,
  "UPDATE pg_constraint c SET convalidated = true FROM held WHERE c.contypid = held.d::regtype AND c.conname = held.n AND c.contype = 'c';",
  'COMMIT;',
];

/**
 * A database as empty as a new one, in the place of what a load left there.
 * Ready beside it before the other goes, so that `there_again` finds it when
 * nobody was left to give it the name.
 */
const EMPTY = 'flui_empty';
/** One that is set as the one in `was`, and has nothing in it. */
export const LIKE_IT = (name: string, owner: string): string[] => [
  `SELECT concat_ws(' ', format('CREATE DATABASE %I TEMPLATE template0 OWNER %I ENCODING %L LC_COLLATE %L LC_CTYPE %L', ${name}, ${owner}, pg_encoding_to_char(encoding), datcollate, datctype),`,
  "  CASE j->>'datlocprovider' WHEN 'i' THEN format('LOCALE_PROVIDER icu ICU_LOCALE %L', coalesce(j->>'datlocale', j->>'daticulocale')) WHEN 'b' THEN format('LOCALE_PROVIDER builtin BUILTIN_LOCALE %L', j->>'datlocale') END,",
  "  'ICU_RULES ' || quote_literal(j->>'daticurules'), 'TABLESPACE ' || quote_ident((SELECT spcname FROM pg_tablespace t WHERE t.oid = dattablespace AND spcname <> 'pg_default'))) FROM was",
  String.raw`\gexec`,
  `INSERT INTO pg_db_role_setting SELECT d.oid, s.setrole, s.setconfig FROM pg_db_role_setting s JOIN was ON s.setdatabase = was.oid, pg_database d WHERE d.datname = ${name};`,
];
export const WAS =
  "CREATE TEMP TABLE was AS SELECT d.*, to_jsonb(d) AS j FROM pg_database d WHERE datname = :'n';";
const EMPTIED = [
  String.raw`\set n ` + '`cat`',
  'SET client_min_messages = error;',
  `DROP DATABASE IF EXISTS ${EMPTY};`,
  WAS,
  ...LIKE_IT(`'${EMPTY}'`, 'pg_get_userbyid(datdba)'),
  "SELECT format('ALTER DATABASE %I CONNECTION LIMIT %s', '" +
    EMPTY +
    "', datconnlimit) FROM was WHERE datconnlimit >= 0",
  String.raw`\gexec`,
  "SELECT format('DROP DATABASE %I%s', datname, CASE WHEN current_setting('server_version_num')::int >= 130000 THEN ' WITH (FORCE)' END) FROM was",
  String.raw`\gexec`,
  `SELECT format('ALTER DATABASE ${EMPTY} RENAME TO %I', :'n')`,
  String.raw`\gexec`,
];
const THERE_AGAIN = [
  String.raw`\set n ` + '`cat`',
  `SELECT format('ALTER DATABASE ${EMPTY} RENAME TO %I', :'n') FROM pg_database WHERE datname = '${EMPTY}' AND NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'n')`,
  String.raw`\gexec`,
];

/**
 * Two loads at once would each put every row in. A job whose server was given up
 * may still be at it when the next one starts, so the last to come ends what
 * the others are doing, and an earlier one that lost its connection to `HOLD`
 * does nothing more.
 */
const LOADS = 'flui-load-';
const ENDS = (which: string) => [
  `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name ${which} AND pid <> pg_backend_pid();`,
];
const HOLD = ['SELECT 1', String.raw`\watch 0.5`];

/** Tables an extension brought along are not the application's data. */
export const COUNT_TABLES = [
  'SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace',
  "WHERE c.relkind IN ('r', 'p') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'",
  "AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e');",
];

/**
 * Of a load that failed: nothing was wrong with what was loaded, as far as
 * anybody can tell. Who may not sign in is known, and will not later either.
 */
const NOT_OF_IT =
  'connection to server|server closed the connection|terminating connection|could not (receive|send) data|could not translate host name|could not [^:]*: No space left on device|ERROR:  could not (extend|write to|create|open|fsync) file |ERROR:  out of memory';
const REFUSED_ENTRY =
  'no pg_hba.conf entry|authentication failed|permission denied for database|too many (connections|clients)|connection slots';
export const isUnknown = (said: string): string =>
  `grep -E '^(psql|pg_restore)[^ ]*: ' "${said}" | grep -vE '${REFUSED_ENTRY}' | grep -E '${NOT_OF_IT}' > /dev/null`;

const RESTORES = 'pg_restore -d "$L_CONN" --exit-on-error';

/**
 * Expects where it goes in `$L_HOST`, `$L_PORT`, `$L_DB`, who a superuser signs
 * in as there in `$L_USER` and `$L_PASSWORD`, and what `pg_restore` is told
 * besides in `$L_MORE`. What an owner other than a superuser cannot put in or
 * check stops it with `$CLOSED`. Without, that one does, and it is in `$RAN`.
 *
 * What is of a superuser goes in as one, and runs whatever it calls with those
 * rights, no matter who wrote that: so does the next row of the original.
 */
export const LOAD_AS_OWNERS = [
  // `hands <client>`: signed in as the user of the server.
  'hands() (',
  `  export PGAPPNAME="\${ALONE:-flui-load}" PGDATABASE="$L_DB" PGPASSWORD="$L_PASSWORD" PGOPTIONS="${FREE} ${ONLY_ITS_OWN} ${NOTHING_WRITTEN} \${STAYS-}"`,
  '  goes "$@" -U "$L_USER"',
  ')',
  // `hands_of <number> <client>`: signed in with one of the accesses.
  'hands_of() (',
  `  export PGDATABASE="$L_DB" PGPASSWORD="$PASS" PGOPTIONS="${FREE} ${ONLY_ITS_OWN}"`,
  '  WHO="flui_rows_$TAG""_$1"; shift',
  '  goes "$@" -U "$WHO"',
  ')',
  // Whoever watches how much room is left ends what is there and what would follow.
  'goes() {',
  '  still_alone || exit 1',
  '  if [ -n "${LOADER-}" ]; then',
  '    if [ -e "$LOADER.full" ]; then exit 1; fi',
  '    echo "$BASHPID" >> "$LOADER"',
  '  fi',
  '  exec "$@" -h "$L_HOST" -p "$L_PORT"',
  '}',
  ...asked(
    'end_others',
    '',
    ENDS(
      `LIKE '${LOADS}%' AND application_name <> current_setting('application_name')`,
    ),
  ),
  ...asked('end_mine', '', ENDS("= current_setting('application_name')")),
  ...asked('hold', '', HOLD),
  // `alone`: from here on, until `leave`, nobody else loads into this server.
  // `$UNWATCHED`: there is no way to tell, and it goes on without.
  'ALONE=""; UNWATCHED=""',
  'others_ended() { IN="" L_DB=template1 end_others < /dev/null > /dev/null; }',
  'alone() {',
  '  if [ -n "$ALONE$UNWATCHED" ]; then return; fi',
  `  ALONE="${LOADS}$(head -c 6 /dev/urandom | od -An -tx1 | tr -dc 0-9a-f)"`,
  '  GONE=$(mktemp -u)',
  // Two that begin together end each other's, and then this one's is gone too.
  '  if ! { others_ended || { sleep 1; others_ended; }; }; then ALONE=""; return 1; fi',
  // Nothing of this one stays open in it, or whoever reads that would wait for it.
  '  ( IN="" L_DB=template1 LOADER="" hold || true; : > "$GONE"; kill "$(cat "$GONE.of")" || true ) < /dev/null > /dev/null 2>&1 3>&- &',
  // Until the others know, and what they had begun by then has ended too.
  '  sleep 2',
  '  others_ended',
  '}',
  'still_alone() {',
  '  if [ -z "$ALONE" ] || [ ! -e "$GONE" ]; then return; fi',
  '  echo "psql: error: terminating connection: another load began" >&2',
  '  return 1',
  '}',
  // `watched <command>`, which reads what this is given: ended when it is not
  // alone any more, also while nothing of it is on the server yet.
  'watched() {',
  '  still_alone || return 1',
  '  "$@" <&3 3<&- &',
  '  echo "$!" > "$GONE.of"; if [ -e "$GONE" ]; then kill "$!" || true; fi',
  '  RC=0; wait "$!" || RC=$?',
  '  : > "$GONE.of"; return "$RC"',
  '} 3<&0',
  'leave() { if [ -n "$ALONE" ]; then IN="" L_DB=template1 end_mine < /dev/null; fi; }',
  ...asked('ask_share', '-v tag="$TAG" -v refuses="${CLOSED:-no}"', SHARE),
  ...asked('rows_gone', '-v whom="${1:-all}"', ROWS_GONE),
  ...asked('hold_domains', '', HOLD_DOMAINS),
  ...asked('domains_back', '', DOMAINS_BACK),
  ...asked('tables_there', '', COUNT_TABLES),
  `ran() { if [ -n "$1" ]; then RAN="\${RAN:+$RAN, }$(printf '%s\\n' "$1" | awk 'NR > 1 { printf ", " } { printf "%s", $0 }')"; fi; }`,
  // The user of the server has nothing to do while others put their rows in.
  ...asked('may_wait', '', [
    "SELECT '-c idle_session_timeout=0' FROM pg_settings WHERE name = 'idle_session_timeout';",
  ]),
  // An access is only good for a while, and indexes take longer than that.
  ...asked('good_again', '-v who="flui_rows_$TAG""_$1"', [
    "SELECT format('ALTER ROLE %I VALID UNTIL %L', :'who', clock_timestamp() + interval '5 minutes')",
    String.raw`\gexec`,
  ]),
  ...asked('ask_emptied', '', EMPTIED),
  ...asked('ask_there_again', '', THERE_AGAIN),
  `emptied() { printf '%s' "$1" | IN="" L_DB=template1 ask_emptied > /dev/null; }`,
  `there_again() { printf '%s' "$1" | IN="" L_DB=template1 ask_there_again > /dev/null 2>&1 || true; }`,
  // `may_enter GRANT TO`, `may_enter REVOKE FROM`: who may see it while it is half there.
  'may_enter() {',
  '  hands psql -X -q -tA -v ON_ERROR_STOP=1 -v does="$1" -v whom="$2" -f /dev/fd/3 > /dev/null 3<<\'PSQL\'',
  "SELECT format('%s CONNECT, TEMPORARY ON DATABASE %I %s PUBLIC', :'does', current_database(), :'whom')",
  String.raw`\gexec`,
  'PSQL',
  '}',
  // `share <a file of the contents> <name>`: a file for each who puts some of
  // it in, `<name>.<number>`, 0 for the user of the server; how many in `$N`.
  'share() {',
  `  TAG=$(head -c 6 /dev/urandom | od -An -tx1 | tr -dc 0-9a-f)`,
  `  PASS=$(head -c 24 /dev/urandom | od -An -tx1 | tr -dc 0-9a-f)`,
  `  SHARED=$({ printf '%s\\n' "$PASS"; cat "$1"; } | ask_share) || return 1`,
  '  case "$SHARED" in',
  '    "!"*) OWED="${SHARED#?}"; return 1 ;;',
  '    "#"*) MANY="${SHARED#?}"; return 1 ;;',
  '  esac',
  `  ran "$(printf '%s\\n' "$SHARED" | sed -n 's/^? //p')"`,
  '  N="${SHARED%%[!0-9]*}"',
  '  for K in $(seq 0 "$N"); do : > "$2.$K"; done',
  `  printf '%s\\n' "$SHARED" | awk -v to="$2" 'NR == FNR { if (FNR > 1 && $1 !~ /^[+?]$/) of[$1] = $2; next } { print > (to "." (of[FNR] + 0)) }' - "$1"`,
  '}',
  // What a table's owner had taken from itself goes again.
  'share_ends() {',
  `  printf '%s\\n' "$SHARED" | sed -n 's/^+ //p' | ask_given_back || return 1`,
  '  rows_gone > /dev/null',
  '}',
  ...asked('ask_given_back', '', [
    String.raw`\set d ` + '`cat`',
    "SELECT format('REVOKE INSERT ON %s FROM %I', split_part(l, ' ', 1)::oid::regclass, pg_get_userbyid(split_part(l, ' ', 2)::oid)) FROM unnest(string_to_array(:'d', E'\\n')) l WHERE l <> ''",
    String.raw`\gexec`,
  ]),
  // `puts <number>`: of the dump it is given, the rows of one of them.
  'puts() {',
  '  if [ "$1" = 0 ]; then WITH=hands; else WITH="hands_of $1"; fi',
  `  RC=0; $WITH ${RESTORES} $L_MORE -L "$PLACE/rows.$1" || RC=$?`,
  '  if [ "$RC" -ne 0 ]; then',
  '    if [ "$RC" -gt 128 ]; then echo "pg_restore: error: terminating connection: killed" >&2; fi',
  '    ( set -C; echo "$1" > "$PLACE/first" ) 2> /dev/null',
  '    return 1',
  '  fi',
  // Read to its end, or whoever sends the rest would take it for a failure.
  '  cat > /dev/null',
  '}',
  // `load_as_owners`: a dump, read once. What stops it is in `$OWED`, tables
  // nobody could put rows in; `$MANY`, too many owners; or `$ROWS_OF`, whose
  // rows did not go in. Nothing of it is to be used when it fails.
  'load_as_owners() {',
  '  OWED=""; MANY=""; ROWS_OF=""; RAN=""; IN=""; STAYS=""',
  '  alone || return 1',
  '  STAYS=$(may_wait < /dev/null) || return 1',
  '  PLACE=$(mktemp -d); HEAD="$PLACE/head"; : > "$HEAD"; BLOCKS=1',
  String.raw`  L_CONN=$(printf '%s' "$L_DB" | sed "s/[\\\\']/\\\\&/g"); L_CONN="dbname='$L_CONN'"`,
  // Its contents come first, and no more than them is kept.
  '  until LIST=$(pg_restore -l "$HEAD" 2> /dev/null); do',
  '    SIZE=$(wc -c < "$HEAD")',
  '    dd bs=65536 count="$BLOCKS" iflag=fullblock 2> /dev/null >> "$HEAD" || return 1',
  '    if [ "$(wc -c < "$HEAD")" -eq "$SIZE" ]; then pg_restore -l "$HEAD" > /dev/null; return 1; fi',
  '    BLOCKS=$((BLOCKS * 2))',
  '  done',
  '  views_apart',
  // Names are written as they were in the original.
  `  IN=$(pg_restore --file=- -L /dev/null "$HEAD" | sed -n "s/^SET client_encoding = '\\([A-Za-z0-9_-]*\\)';$/\\1/p") || return 1`,
  '  for PART in pre-data data post-data; do',
  `    pg_restore -l --section="$PART" $L_MORE "$HEAD" | grep -vE '^;|^[0-9]+; [0-9]+ [0-9]+ MATERIALIZED VIEW DATA ' > "$PLACE/$PART" || [ $? -eq 1 ] || return 1`,
  '  done',
  '  rows_gone logins < /dev/null > /dev/null || return 1',
  // What a load left there, whole or not, is never loaded over.
  '  THERE_ARE=$(tables_there < /dev/null) || return 1',
  '  if [ "$THERE_ARE" -gt 0 ]; then emptied "$L_DB" || return 1; fi',
  '  may_enter REVOKE FROM < /dev/null || return 1',
  // Each part ends where a domain was just made.
  `  awk -v to="$PLACE/made" '$4 == "DOMAIN" { d = 1 } d && $4 !~ /^(DOMAIN|COMMENT|ACL|SECURITY)$/ { d = 0; n++ } { print > (to "." (n + 0)) }' "$PLACE/pre-data"`,
  '  : > "$PLACE/domains"; K=0',
  '  while [ -e "$PLACE/made.$K" ]; do',
  `    hands ${RESTORES} $L_MORE --clean --if-exists --single-transaction -L "$PLACE/made.$K" "$HEAD" || return 1`,
  '    IN="" hold_domains < /dev/null >> "$PLACE/domains" || return 1',
  '    K=$((K + 1))',
  '  done',
  '  share "$PLACE/data" "$PLACE/rows" || return 1',
  '  PUTTING=(); TO=()',
  '  for K in $(seq 0 "$N"); do',
  '    mkfifo "$PLACE/to.$K" || return 1',
  '    if [ "$K" -gt 0 ]; then TO+=("$PLACE/to.$K"); fi',
  '    puts "$K" < "$PLACE/to.$K" 2> "$PLACE/said.$K" &',
  '    PUTTING+=("$!")',
  '  done',
  '  CUT=""; cat "$HEAD" - | tee ${TO[@]+"${TO[@]}"} > "$PLACE/to.0" || CUT=yes',
  '  for PID in "${PUTTING[@]}"; do wait "$PID" || CUT=yes; done',
  '  cat "$PLACE"/said.* >&2',
  '  if [ -n "$CUT" ]; then',
  '    if [ -s "$PLACE/first" ]; then ROWS_OF=$(rows_of "$(cat "$PLACE/first")" < /dev/null 2> /dev/null) || ROWS_OF=""; fi',
  '    return 1',
  '  fi',
  '  share_ends || return 1',
  '  share "$PLACE/post-data" "$PLACE/after" || return 1',
  // What is said of a constraint, once it is there.
  `  awk -v to="$PLACE" '{ print > (to "/" ($4 == "COMMENT" && $6 == "CONSTRAINT" ? "told" : "first.0")) }' "$PLACE/after.0"`,
  '  for L in "$PLACE/first.0" "$PLACE/told"; do',
  `    if [ -s "$L" ]; then hands ${RESTORES} $L_MORE --single-transaction -L "$L" "$HEAD" || return 1; fi`,
  '    if [ "$L" = "$PLACE/told" ]; then break; fi',
  '    K=1; while [ "$K" -le "$N" ]; do',
  '      good_again "$K" < /dev/null || return 1',
  `      if ! hands_of "$K" ${RESTORES} $L_MORE --single-transaction -L "$PLACE/after.$K" "$HEAD" 2> "$PLACE/why"; then`,
  '        cat "$PLACE/why" >&2',
  `        if ${isUnknown('$PLACE/why')} || [ -n "\${CLOSED-}" ]; then ROWS_OF=$(rows_of "$K" < /dev/null 2> /dev/null) || ROWS_OF=""; return 1; fi`,
  `        hands ${RESTORES} $L_MORE --single-transaction -L "$PLACE/after.$K" "$HEAD" || return 1`,
  `        ran "$(sed -E 's/^[0-9]+; [0-9]+ [0-9]+ (CHECK|FK) CONSTRAINT //' "$PLACE/after.$K")"`,
  '      fi',
  '      K=$((K + 1))',
  '    done',
  '  done',
  '  if [ "$N" -gt 0 ]; then share_ends || return 1; fi',
  '  IN="" domains_back < "$PLACE/domains" > /dev/null || return 1',
  '  may_enter GRANT TO < /dev/null || return 1',
  '  rm -r "$PLACE"',
  '}',
  'rows_of() {',
  '  hands psql -X -q -tA -v ON_ERROR_STOP=1 -v who="flui_rows_$TAG""_$1" -f /dev/fd/3 3<<\'PSQL\'',
  `SELECT ${ONE_LINE('pg_get_userbyid(m.roleid)')} FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = :'who';`,
  'PSQL',
  '}',
].join('\n');
