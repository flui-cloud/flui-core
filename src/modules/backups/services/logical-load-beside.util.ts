import { ACCESS_OF, statements } from './logical-dump-description.util';
import { LIKE_IT, WAS, asked } from './logical-load-owners.util';

/**
 * Where a backup goes in under its own owners: a database beside the one it is
 * for, which takes its place once all of it is there. Until then nobody else
 * sees any of it, and whatever stops it leaves the other as it was.
 *
 * Every script here ends up in a Job's `command`, where `$$` is folded into
 * `$`: dollar quoting has to carry a tag.
 */

const NAMED = 'flui_load_';
const OF_FLUI = 'flui: of a load that is not over';
/** Of `d`. A superuser's, or anybody could have their own taken for one. */
export const IS_BESIDE = `(d.datname ~ '^${NAMED}[0-9a-f]{12}$' AND shobj_description(d.oid, 'pg_database') = '${OF_FLUI}' AND (SELECT rolsuper FROM pg_roles WHERE oid = d.datdba))`;

/**
 * What may be done with what the server itself brought, and what in a new
 * database: `pg_init_privs` says it, but for what a server is made with last.
 */
const BROUGHT = [
  `SELECT 'pg_namespace'::regclass, oid, 0, nspacl, CASE WHEN nspname = 'information_schema' THEN acldefault('n', nspowner) || makeaclitem(0, nspowner, 'USAGE', false) END FROM pg_namespace`,
  `SELECT 'pg_class'::regclass, oid, 0, relacl, CASE WHEN relnamespace = to_regnamespace('information_schema') THEN acldefault('r', relowner) || makeaclitem(0, relowner, 'SELECT', false) END FROM pg_class`,
  // Those of a column are written down under its table.
  `SELECT 'pg_class'::regclass, attrelid, attnum, attacl, NULL FROM pg_attribute`,
  ...['proacl pg_proc', 'typacl pg_type', 'lanacl pg_language'].map((one) => {
    const [acl, of] = one.split(' ');
    return `SELECT '${of}'::regclass, oid, 0, ${acl}, NULL FROM ${of}`;
  }),
].join(' UNION ALL ');

/** Anything a new database would not have, whatever it is and whoever made it. */
const HOLDS = [
  // Nearly all there can be is of a schema, a function or a table.
  'EXISTS (SELECT 1 FROM pg_depend WHERE objid >= 16384)',
  "EXISTS (SELECT 1 FROM pg_namespace WHERE oid >= 16384 AND nspname !~ '^pg_(toast_)?temp_')",
  ...[
    'pg_extension',
    'pg_cast',
    'pg_language',
    'pg_foreign_data_wrapper',
    'pg_event_trigger',
    'pg_publication',
  ].map((catalog) => `EXISTS (SELECT 1 FROM ${catalog} WHERE oid >= 16384)`),
  'EXISTS (SELECT 1 FROM pg_largeobject_metadata)',
  'EXISTS (SELECT 1 FROM pg_default_acl)',
  'EXISTS (SELECT 1 FROM pg_shdepend s JOIN pg_database d ON d.oid = s.dbid WHERE d.datname = current_database())',
  'EXISTS (SELECT 1 FROM pg_subscription s JOIN pg_database d ON d.oid = s.subdbid WHERE d.datname = current_database())',
  'EXISTS (SELECT 1 FROM pg_replication_slots WHERE database = current_database())',
  "NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'public' AND obj_description(oid, 'pg_namespace') = 'standard public schema')",
  `EXISTS (SELECT 1 FROM (${BROUGHT}) o(c, o, s, acl, begins) LEFT JOIN pg_init_privs i ON i.classoid = o.c AND i.objoid = o.o AND i.objsubid = o.s WHERE o.acl IS DISTINCT FROM i.initprivs AND (i.objoid IS NOT NULL OR o.acl IS DISTINCT FROM o.begins))`,
].join(' OR ');

const MADE = [
  WAS,
  ...LIKE_IT(":'b'", 'current_user'),
  `SELECT format('COMMENT ON DATABASE %I IS %L', :'b', '${OF_FLUI}')`,
  String.raw`\gexec`,
];
const GONE = [
  // It waits for every session of the server, and one of them may never answer.
  "SET statement_timeout = '2min';",
  `SELECT format('DROP DATABASE %I%s', d.datname, CASE WHEN current_setting('server_version_num')::int >= 130000 THEN ' WITH (FORCE)' END) FROM pg_database d WHERE ${IS_BESIDE} AND d.datname = :'b'`,
  String.raw`\gexec`,
];
/** One that listens to another server cannot be dropped, and what it has there is of the original. */
const LISTENS_NO_MORE = [
  'SET session_replication_role = replica;',
  "SELECT format(does, subname) FROM pg_subscription s JOIN pg_database d ON d.oid = s.subdbid, unnest(ARRAY['ALTER SUBSCRIPTION %I DISABLE', 'ALTER SUBSCRIPTION %I SET (slot_name = NONE)', 'DROP SUBSCRIPTION %I']) WITH ORDINALITY x(does, i) WHERE d.datname = current_database() ORDER BY s.oid, i",
  String.raw`\gexec`,
];

const TOO_LONG =
  "IF clock_timestamp() > began + interval '20 seconds' THEN RETURN; END IF;";
const WAITS = (until: string) =>
  `    PERFORM pg_stat_clear_snapshot(); EXIT WHEN ${until}; ${TOO_LONG} PERFORM pg_sleep(0.02);`;
const IS_THERE = 'EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = who)';
/**
 * In the one that is to go. Nobody gets into it while the other session waits to
 * rename it, so what this one finds is what there will be: it ends whoever is
 * still there, looks, and lets the other go on by leaving, or ends that one.
 * Without an answer, the other does not go on either.
 */
const LOOKS = [
  'SET client_min_messages = error;',
  'DO $flui$ DECLARE who int; began timestamptz := clock_timestamp(); BEGIN',
  "  PERFORM set_config('flui.is', '', false);",
  '  LOOP',
  "    SELECT pid INTO who FROM pg_locks l JOIN pg_database d ON d.oid = l.objid WHERE l.locktype = 'object' AND l.classid = 'pg_database'::regclass AND d.datname = current_database() AND l.mode = 'AccessExclusiveLock' AND l.granted;",
  '    EXIT WHEN who IS NOT NULL;',
  `    ${TOO_LONG}`,
  '    PERFORM pg_sleep(0.02);',
  '  END LOOP;',
  '  began := clock_timestamp();',
  '  LOOP',
  '    PERFORM pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid();',
  WAITS(
    'NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid())',
  ),
  // Once that one gave up, it is nobody's business who is here.
  `    IF NOT ${IS_THERE} THEN RETURN; END IF;`,
  '  END LOOP;',
  `  IF NOT (${HOLDS}) THEN PERFORM set_config('flui.is', 'empty', false); RETURN; END IF;`,
  '  PERFORM pg_terminate_backend(who);',
  '  LOOP',
  WAITS(`NOT ${IS_THERE}`),
  '  END LOOP;',
  "  PERFORM set_config('flui.is', 'held', false);",
  'END $flui$;',
  "SELECT current_setting('flui.is');",
];
/** All of it or nothing, and the one that goes is from then on one to be dropped. */
const SWAPPED = [
  String.raw`\set d ` + '`cat`',
  'SET client_min_messages = error;',
  'BEGIN;',
  "SELECT format('ALTER DATABASE %I RENAME TO %I', :'n', :'o')",
  String.raw`\gexec`,
  // As it is now that nobody else can change it.
  "CREATE TEMP TABLE was AS SELECT d.*, pg_get_userbyid(d.datdba) AS owner, shobj_description(d.oid, 'pg_database') AS said FROM pg_database d WHERE d.datname = :'o';",
  // What was found there, from whoever looked.
  String.raw`\set is ` +
    '`I=0; until [ -e "$SEEN" ] || [ "$I" -gt 250 ]; do I=$((I + 1)); sleep 0.1; done; cat "$SEEN"`',
  "SELECT :'is' = 'empty' AS is_empty \\gset",
  String.raw`\if :is_empty`,
  String.raw`\else`,
  'SELECT 1 / 0;',
  String.raw`\endif`,
  "SELECT format(does, :'n', :'o', :'b', owner, datconnlimit, said, datistemplate::text) FROM was, unnest(ARRAY[",
  `  'ALTER DATABASE %2$I OWNER TO CURRENT_USER', 'ALTER DATABASE %2$I IS_TEMPLATE false', 'COMMENT ON DATABASE %2$I IS ''${OF_FLUI}''',`,
  "  'ALTER DATABASE %3$I RENAME TO %1$I', 'ALTER DATABASE %1$I OWNER TO %4$I', 'ALTER DATABASE %1$I CONNECTION LIMIT %5$s', 'ALTER DATABASE %1$I IS_TEMPLATE %7$s', 'COMMENT ON DATABASE %1$I IS %6$L']) WITH ORDINALITY x(does, i) ORDER BY i",
  String.raw`\gexec`,
  "SELECT format(does, :'n', owner) FROM was, unnest(ARRAY['REVOKE ALL ON DATABASE %1$I FROM PUBLIC', 'REVOKE ALL ON DATABASE %1$I FROM %2$I']) does WHERE datacl IS NOT NULL",
  String.raw`\gexec`,
  "SELECT format('GRANT %s ON DATABASE %I TO %s%s', a.privilege_type, :'n', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END, CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' END) FROM was, aclexplode(datacl) a",
  String.raw`\gexec`,
  ...ACCESS_OF(":'n'"),
  // Those of the backup, and what else is set for the other.
  "CREATE TEMP TABLE sets AS SELECT s.setrole, e, i, d.datname = :'n' AS is_new FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase, unnest(s.setconfig) WITH ORDINALITY x(e, i) WHERE d.datname IN (:'n', :'o');",
  "DELETE FROM pg_db_role_setting s USING pg_database d WHERE s.setdatabase = d.oid AND d.datname = :'n';",
  "INSERT INTO pg_db_role_setting SELECT d.oid, x.setrole, array_agg(x.e ORDER BY x.is_new, x.i) FROM sets x, pg_database d WHERE d.datname = :'n' AND (x.is_new OR NOT EXISTS (SELECT 1 FROM sets y WHERE y.is_new AND y.setrole = x.setrole AND split_part(y.e, '=', 1) = split_part(x.e, '=', 1))) GROUP BY d.oid, x.setrole;",
  'COMMIT;',
];

/** After `LOAD_AS_OWNERS`, and with what it expects. */
export const LOAD_BESIDE = [
  ...asked('ask_beside', '-v n="$1" -v b="$2"', MADE),
  ...asked('ask_leftovers', '', [
    `SELECT d.datname FROM pg_database d WHERE ${IS_BESIDE} ORDER BY 1;`,
  ]),
  ...asked('listens_no_more', '', LISTENS_NO_MORE),
  ...asked('ask_gone', '-v b="$1"', GONE),
  // Those it was made with are only for the load: it takes them as they are then.
  ...asked('sets_nothing', '', [
    'DELETE FROM pg_db_role_setting s USING pg_database d WHERE s.setdatabase = d.oid AND d.datname = current_database();',
  ]),
  ...asked('ask_held', '', [
    `SELECT CASE WHEN ${HOLDS} THEN 'held' ELSE 'empty' END;`,
  ]),
  ...asked('looks', '', LOOKS),
  ...asked('ask_swapped', '-v n="$1" -v b="$2" -v o="$3"', SWAPPED),
  `named() { echo "${NAMED}$(head -c 6 /dev/urandom | od -An -tx1 | tr -dc 0-9a-f)"; }`,
  // `beside <database>`: one as it is, in `$BESIDE`.
  'BESIDE=""; STUCK=""',
  'beside() { BESIDE=$(named); IN="" L_DB=template1 ask_beside "$1" "$BESIDE" < /dev/null > /dev/null; }',
  // `beside_gone`: none of any load is there any more, but for those in `$STUCK`.
  'beside_gone() {',
  '  STUCK=""; if [ -n "$UNWATCHED" ]; then return; fi',
  '  for LEFT in $(IN="" L_DB=template1 ask_leftovers < /dev/null); do',
  '    IN="" L_DB="$LEFT" listens_no_more < /dev/null > /dev/null || true',
  '    IN="" L_DB=template1 ask_gone "$LEFT" < /dev/null > /dev/null || STUCK="${STUCK:+$STUCK, }$LEFT"',
  '  done',
  '}',
  // `is_held <database>`. One that does not answer is left as it is.
  'is_held() { [ "$(IN="" L_DB="$1" ask_held < /dev/null || true)" != empty ]; }',
  // `swap <database>`: `$BESIDE` in its place, with the access that is said in
  // `$ACCESS`. What was in the way of it is in `$FOUND`: `held` when somebody
  // had put something there.
  'swap() {',
  '  for _ in 1 2 3; do',
  '    SEEN=$(mktemp -u); export SEEN',
  '    ( IN="" L_DB="$1" looks < /dev/null > "$SEEN.now" || true; mv "$SEEN.now" "$SEEN" ) 2> /dev/null &',
  '    LOOKING="$!"; DONE=""',
  '    if printf \'%s\' "$ACCESS" | IN="" L_DB=template1 ask_swapped "$1" "$BESIDE" "$(named)" > /dev/null; then DONE=yes; fi',
  '    wait "$LOOKING" || true; FOUND=$(cat "$SEEN")',
  '    if [ -n "$DONE" ]; then return; fi',
  '    if [ "$FOUND" = held ]; then return 1; fi',
  '  done',
  '  return 1',
  '}',
  ...statements('may_access', [
    'BEGIN;',
    ...ACCESS_OF('current_database()'),
    'ROLLBACK;',
  ]),
].join('\n');
