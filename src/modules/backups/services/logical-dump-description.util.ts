/**
 * What recreates a Postgres database outside its dump: who uses it, who owns
 * it, what they may do and how it is set. It is one JSON document from the
 * source to the statements, which only the server that runs them writes, each
 * whole: a name or a value may hold a line break, a quote or a statement of its
 * own, and is never read as anything but a name or a value.
 *
 * Every script here ends up in a Job's `command`, where `$$` is folded into
 * `$`: dollar quoting has to carry a tag.
 */

/**
 * For every session of Flui's own, most of them of a superuser: a function that
 * somebody left in a schema of the database must not answer for the server's.
 */
export const ONLY_ITS_OWN = '-c search_path=pg_catalog';

export const PSQL =
  'psql -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=terse';

/** Who puts the rows in while a load goes on: of nobody's database, even if one was left there. */
export const PUTS_ROWS = 'flui: puts the rows in';

/**
 * `kept`: every role the database needs. Those that own something in it, are
 * granted something or have settings of their own there, whoever reaches it as
 * a member of one of them, and the groups all of these belong to.
 */
export const ROLES_OF_DATABASE = [
  'WITH RECURSIVE d AS (SELECT * FROM pg_database WHERE datname = current_database()),',
  `passing AS (SELECT oid FROM pg_roles WHERE shobj_description(oid, 'pg_authid') = '${PUTS_ROWS}'),`,
  'named AS (SELECT oid FROM (SELECT datdba AS oid FROM d',
  "  UNION SELECT s.refobjid FROM pg_shdepend s, d WHERE s.refclassid = 'pg_authid'::regclass",
  "    AND (s.dbid = d.oid OR (s.classid = 'pg_database'::regclass AND s.objid = d.oid))",
  '  UNION SELECT s.setrole FROM pg_db_role_setting s, d WHERE s.setdatabase = d.oid AND s.setrole <> 0) x WHERE oid NOT IN (SELECT oid FROM passing)),',
  'members AS (SELECT oid FROM named',
  '  UNION SELECT a.member FROM pg_auth_members a JOIN members ON a.roleid = members.oid WHERE a.member NOT IN (SELECT oid FROM passing)),',
  'kept AS (SELECT oid FROM members',
  '  UNION SELECT a.roleid FROM pg_auth_members a JOIN kept ON a.member = kept.oid)',
].join('\n');

/** The one a server was made with: nothing says what it owns. */
export const FIRST_ROLE = 10;

const all = (what: string) =>
  `(SELECT coalesce(jsonb_agg(x), '[]') FROM (${what}) x)`;

/**
 * Passwords go along as what they are checked against: an application that
 * finds its role already there does not set its password again, so a role
 * without one would lock it out.
 */
export const DESCRIBE_DATABASE = [
  'describe_database() {',
  `  PGCLIENTENCODING=UTF8 PGDATABASE="$1" ${PSQL} -tA <<'SQL'`,
  ROLES_OF_DATABASE,
  "SELECT jsonb_build_object('flui', 1,",
  `  'first', (SELECT rolname FROM pg_roles WHERE oid = ${FIRST_ROLE}),`,
  "  'database', (SELECT jsonb_build_object('name', datname, 'encoding', pg_encoding_to_char(encoding), 'collate', datcollate, 'ctype', datctype, 'owner', pg_get_userbyid(datdba),",
  // A new database lets everyone connect; one whose grants were changed says
  // itself who may, and listing its grants alone would leave that door open.
  `    'access', CASE WHEN datacl IS NOT NULL THEN ${all('SELECT CASE WHEN a.grantee <> 0 THEN pg_get_userbyid(a.grantee) END AS who, a.privilege_type AS may, a.is_grantable AS passes FROM aclexplode(datacl) a WHERE a.grantee NOT IN (SELECT oid FROM passing)')} END) FROM d),`,
  // A dump stops at a grant to somebody who is not there, and it has theirs.
  "  'passing', (SELECT coalesce(jsonb_agg(rolname), '[]') FROM pg_roles r JOIN passing USING (oid) WHERE EXISTS (SELECT 1 FROM pg_shdepend s, d WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = r.oid AND s.dbid = d.oid)),",
  `  'roles', ${all(
    `SELECT r.rolname AS name, r.rolcanlogin AS login, r.rolsuper AS super, r.rolcreatedb AS createdb, r.rolcreaterole AS createrole, r.rolbypassrls AS bypassrls, r.rolinherit AS inherit, r.rolconnlimit AS most, r.rolvaliduntil AS until, r.rolpassword AS password FROM pg_authid r JOIN kept USING (oid) WHERE r.rolname <> current_user AND r.rolname !~ '^pg_'`,
  )},`,
  // The two options PostgreSQL 16 added are written only when they are not
  // what a plain GRANT gives, and read so that older servers can answer.
  `  'members', ${all(
    `SELECT g.rolname AS role, m.rolname AS member, bool_or(a.admin_option) AS admin, CASE WHEN bool_or((to_jsonb(a)->>'inherit_option')::boolean) <> m.rolinherit THEN NOT m.rolinherit END AS inherit, CASE WHEN NOT bool_or((to_jsonb(a)->>'set_option')::boolean) THEN false END AS "set" FROM pg_auth_members a JOIN pg_roles g ON g.oid = a.roleid JOIN pg_roles m ON m.oid = a.member WHERE a.roleid IN (SELECT oid FROM kept) AND a.member IN (SELECT oid FROM kept) AND m.rolname !~ '^pg_' GROUP BY g.rolname, m.rolname, m.rolinherit`,
  )},`,
  `  'settings', ${all(
    `SELECT CASE WHEN s.setrole <> 0 THEN pg_get_userbyid(s.setrole) END AS role, s.setdatabase <> 0 AS here, split_part(entry, '=', 1) AS name, substr(entry, strpos(entry, '=') + 1) AS value FROM d, pg_db_role_setting s, unnest(s.setconfig) entry WHERE s.setdatabase = d.oid OR (s.setdatabase = 0 AND s.setrole IN (SELECT oid FROM kept))`,
  )});`,
  'SQL',
  '}',
].join('\n');

/** How many roles besides the user of the server the database needs. */
export const MORE_ROLES = [
  'more_roles() {',
  `  PGDATABASE="$1" ${PSQL} -tA <<'SQL'`,
  ROLES_OF_DATABASE,
  "SELECT count(*) FROM pg_roles r JOIN kept USING (oid) WHERE r.rolname <> current_user AND r.rolname !~ '^pg_';",
  'SQL',
  '}',
].join('\n');

const LITERAL = String.raw`( ?E?'(?:[^'\\]|''|\\.)*')`;
const NAME = String.raw`("(?:[^"]|"")+"|[a-z_][a-z0-9_$]*)`;
const LISTED = String.raw`((?:"(?:[^"]|"")*"|[^\s",;'()]+)(?:, ?(?:"(?:[^"]|"")*"|[^\s",;'()]+))*)`;
/** How 0.17.0-rc.1 to rc.9 wrote one, a statement a line. */
const WRITTEN_BEFORE = {
  role: String.raw`DO \$flui\$ BEGIN IF NOT EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = ${LITERAL}\) THEN CREATE ROLE ${NAME} WITH (LOGIN|NOLOGIN)( SUPERUSER)?( CREATEDB)?( CREATEROLE)?( BYPASSRLS)?( NOINHERIT)?(?: PASSWORD ${LITERAL})?; END IF; END \$flui\$;\n`,
  member: String.raw`GRANT ${NAME} TO ${NAME}(?: WITH (ADMIN OPTION)?(?:, )?(?:INHERIT (TRUE|FALSE))?(?:, )?(SET FALSE)?)?;\n`,
  database: String.raw`SELECT ${LITERAL} WHERE NOT EXISTS \(SELECT 1 FROM pg_database WHERE datname = ${LITERAL}\) \\gexec\n`,
  owner: String.raw`ALTER DATABASE ${NAME} OWNER TO ${NAME};\n`,
  closed: String.raw`REVOKE ALL ON DATABASE ${NAME} FROM PUBLIC;\n`,
  access: String.raw`GRANT ([A-Z]+) ON DATABASE ${NAME} TO (?:(PUBLIC)|${NAME})( WITH GRANT OPTION)?;\n`,
  setting: String.raw`ALTER (?:DATABASE ${NAME}|ROLE ${NAME}(?: IN DATABASE ${NAME})?) SET ${NAME} TO (?:${LITERAL}|${LISTED});\n`,
};
const MADE_BEFORE = String.raw`^CREATE DATABASE (?:"(?:[^"]|"")+"|[a-z_][a-z0-9_$]*) TEMPLATE template0 ENCODING ${LITERAL} LC_COLLATE ${LITERAL} LC_CTYPE ${LITERAL}\Z`;
const plain = (name: string) =>
  `CASE WHEN ${name} LIKE '"%' THEN replace(substr(${name}, 2, length(${name}) - 2), '""', '"') ELSE ${name} END`;
const value = (literal: string) =>
  String.raw`(CASE WHEN ltrim(${literal}) LIKE 'E%' THEN replace(replace(substr(ltrim(${literal}), 3, length(ltrim(${literal})) - 3), '''''', ''''), '\\', '\') ELSE replace(substr(ltrim(${literal}), 2, length(ltrim(${literal})) - 2), '''''', '''') END)`;
const next = (kind: keyof typeof WRITTEN_BEFORE) =>
  `m := regexp_match(t, $re$^(${WRITTEN_BEFORE[kind]})$re$);`;
const loop = (kind: keyof typeof WRITTEN_BEFORE, row: string) => [
  "  part := '[]';",
  `  LOOP ${next(kind)} EXIT WHEN m IS NULL; t := substr(t, length(m[1]) + 1);`,
  `    part := part || jsonb_build_array(jsonb_build_object(${row}));`,
  '  END LOOP;',
];
/** Read from its start to its end, or not at all. */
const FROM_BEFORE = [
  `SELECT set_config('flui.d', :'d', false) \\gset`,
  "DO $flui$ DECLARE t text := current_setting('flui.d') || E'\\n'; m text[]; n text[]; name text; part jsonb; r jsonb; BEGIN",
  "  t := substr(t, length('-- flui database: ') + 1);",
  "  name := substr(t, 1, strpos(t, E'\\nSET client_min_messages = warning;\\n') - 1);",
  "  t := substr(t, length(name) + length(E'\\nSET client_min_messages = warning;\\n') + 1);",
  '  r := \'{"flui": 1}\';',
  ...loop(
    'role',
    `'name', ${value('m[2]')}, 'login', m[4] = 'LOGIN', 'super', m[5] IS NOT NULL, 'createdb', m[6] IS NOT NULL, 'createrole', m[7] IS NOT NULL, 'bypassrls', m[8] IS NOT NULL, 'inherit', m[9] IS NULL, 'most', -1, 'password', ${value('m[10]')}`,
  ),
  "  r := r || jsonb_build_object('roles', part);",
  ...loop(
    'member',
    `'role', ${plain('m[2]')}, 'member', ${plain('m[3]')}, 'admin', m[4] IS NOT NULL, 'inherit', m[5]::boolean, 'set', CASE WHEN m[6] IS NOT NULL THEN false END`,
  ),
  "  r := r || jsonb_build_object('members', part);",
  `  ${next('database')}`,
  `  n := regexp_match(${value('m[2]')}, $re$${MADE_BEFORE}$re$);`,
  `  IF n IS NULL OR ${value('m[3]')} <> name THEN RAISE EXCEPTION 'not a description'; END IF;`,
  '  t := substr(t, length(m[1]) + 1);',
  `  ${next('owner')}`,
  "  IF m IS NULL THEN RAISE EXCEPTION 'not a description'; END IF;",
  '  t := substr(t, length(m[1]) + 1);',
  `  r := r || jsonb_build_object('database', jsonb_build_object('name', name, 'encoding', ${value('n[1]')}, 'collate', ${value('n[2]')}, 'ctype', ${value('n[3]')}, 'owner', ${plain('m[3]')}));`,
  `  ${next('closed')}`,
  '  IF m IS NOT NULL THEN t := substr(t, length(m[1]) + 1);',
  ...loop(
    'access',
    `'who', CASE WHEN m[4] IS NULL THEN ${plain('m[5]')} END, 'may', m[2], 'passes', m[6] IS NOT NULL`,
  ),
  "    r := jsonb_set(r, '{database,access}', part);",
  '  END IF;',
  ...loop(
    'setting',
    `'role', ${plain('m[3]')}, 'here', m[2] IS NOT NULL OR m[4] IS NOT NULL, 'name', ${plain('m[5]')}, 'value', coalesce(${value('m[6]')}, m[7])`,
  ),
  "  IF btrim(t, E'\\n') <> '' THEN RAISE EXCEPTION 'not a description'; END IF;",
  "  PERFORM set_config('flui.d', (r || jsonb_build_object('settings', part))::text, false);",
  'END $flui$;',
  "SELECT current_setting('flui.d');",
].join('\n');

/** Settings that are lists: each of its members is a literal of its own. */
const LISTS =
  "'search_path', 'temp_tablespaces', 'session_preload_libraries', 'shared_preload_libraries', 'local_preload_libraries', 'unix_socket_directories'";
/** Of a list as it is written down, each as the server reads it. */
const MEMBERS = `SELECT coalesce(replace(e.m[1], '""', '"'), CASE WHEN lower(x->>'name') IN ('search_path', 'temp_tablespaces') THEN lower(e.m[2]) ELSE e.m[2] END) AS m, e.i FROM regexp_matches(x->>'value', '"((?:[^"]|"")*)"|([^",\\s]+)', 'g') WITH ORDINALITY e(m, i)`;
const SET_TO = [
  `CASE WHEN lower(x->>'name') NOT IN (${LISTS}) THEN quote_literal(x->>'value') ELSE`,
  `coalesce((SELECT string_agg(quote_literal(m), ', ' ORDER BY i) FROM (${MEMBERS}) y), '''''') END`,
].join(' ');

/** How `pg_restore -l` calls one, and so how `$VIEWS` does. */
export const VIEW_LABEL =
  "translate(concat_ws(' ', n.nspname, c.relname, pg_get_userbyid(c.relowner)), E'\\r\\n', '  ')";
const NOT_COMPUTED = `FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_roles r ON r.oid = c.relowner WHERE c.relkind = 'm' AND NOT c.relispopulated AND ${VIEW_LABEL} = ANY (string_to_array(current_setting('flui.d'), E'\\n'))`;
export const statements = (name: string, lines: string[]) => [
  `${name}() {`,
  `  told "$@" 3<<'PSQL'`,
  String.raw`\set d ` + '`cat`',
  ...lines,
  'PSQL',
  '}',
];

/** What is given on whatever is made from now on, of `d`. */
export const DEFAULTS_ON =
  "CASE d.defaclobjtype WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'FUNCTIONS' WHEN 'T' THEN 'TYPES' WHEN 'n' THEN 'SCHEMAS' ELSE 'LARGE OBJECTS' END";
/** Back to what a new database has. */
export const DEFAULTS_GONE = (where: string[] = []): string[] => [
  "SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I %s %s ALL ON %s %s %s', r.rolname, CASE WHEN d.defaclnamespace <> 0 THEN format('IN SCHEMA %I', n.nspname) END, v.does,",
  `  ${DEFAULTS_ON},`,
  "  CASE v.does WHEN 'GRANT' THEN 'TO' ELSE 'FROM' END, CASE WHEN v.who = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(v.who)) END)",
  'FROM pg_default_acl d JOIN pg_roles r ON r.oid = d.defaclrole LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace,',
  "  LATERAL (SELECT DISTINCT 1 AS i, 'REVOKE' AS does, grantee AS who FROM aclexplode(d.defaclacl)",
  "    UNION ALL SELECT 2, 'GRANT', grantee FROM (SELECT DISTINCT grantee FROM aclexplode(acldefault(CASE d.defaclobjtype WHEN 'S' THEN 's' ELSE d.defaclobjtype END, d.defaclrole))) o WHERE d.defaclnamespace = 0) v",
  ...where,
  'ORDER BY d.oid, v.i',
  String.raw`\gexec`,
];

/** Who has the database `name`, and what others may do with it, as it is said in `d`. */
export const ACCESS_OF = (name: string): string[] => [
  `SELECT format('ALTER DATABASE %I OWNER TO %I', ${name}, x.owner) FROM (SELECT :'d'::jsonb->'database'->>'owner' AS owner) x WHERE x.owner IS NOT NULL`,
  String.raw`\gexec`,
  `SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', ${name}) WHERE jsonb_typeof(:'d'::jsonb->'database'->'access') = 'array'`,
  String.raw`\gexec`,
  `SELECT format('GRANT %s ON DATABASE %I TO %s%s', a.may, ${name}, CASE WHEN a.who IS NULL THEN 'PUBLIC' ELSE quote_ident(a.who) END, CASE WHEN a.passes THEN ' WITH GRANT OPTION' END)`,
  "FROM jsonb_to_recordset(CASE WHEN jsonb_typeof(:'d'::jsonb->'database'->'access') = 'array' THEN :'d'::jsonb->'database'->'access' ELSE '[]' END) a(who text, may text, passes boolean) WHERE a.may IN ('CREATE', 'CONNECT', 'TEMPORARY')",
  String.raw`\gexec`,
];

/**
 * Each takes `<psql and its options>` and reads `$DESCRIPTION`. Whatever is run
 * is written by the server that runs it, from the names and the values alone:
 * `psql` reads commands of its own in a script, and here none is ever in one.
 */
export const FROM_DESCRIPTION = [
  `told() { printf '%s' "$DESCRIPTION" | PGCLIENTENCODING=UTF8 "$@" -tA -f /dev/fd/3; }`,
  ...statements('from_before', [FROM_BEFORE]),
  // `read_description`: 1 when what is there is none, which is left as it is.
  'read_description() {',
  '  case "$DESCRIPTION" in',
  `    '{'*) ;;`,
  `    '-- flui database: '*) READ=$(from_before "$@") || return 1; DESCRIPTION="$READ" ;;`,
  '    *) return 1 ;;',
  '  esac',
  '}',
  ...statements('described_database', [
    "SELECT :'d'::jsonb->'database'->>'name';",
  ]),
  ...statements('make_roles', [
    'SET client_min_messages = warning;',
    'BEGIN;',
    "SELECT format('CREATE ROLE %I WITH %s', r->>'name', concat_ws(' ',",
    "  CASE WHEN (r->>'login')::boolean THEN 'LOGIN' ELSE 'NOLOGIN' END,",
    "  CASE WHEN (r->>'super')::boolean THEN 'SUPERUSER' END,",
    "  CASE WHEN (r->>'createdb')::boolean THEN 'CREATEDB' END,",
    "  CASE WHEN (r->>'createrole')::boolean THEN 'CREATEROLE' END,",
    "  CASE WHEN (r->>'bypassrls')::boolean THEN 'BYPASSRLS' END,",
    "  CASE WHEN NOT (r->>'inherit')::boolean THEN 'NOINHERIT' END,",
    "  CASE WHEN (r->>'most')::int >= 0 THEN 'CONNECTION LIMIT ' || (r->>'most')::int END,",
    "  'VALID UNTIL ' || quote_literal(r->>'until'),",
    "  CASE WHEN jsonb_typeof(r->'password') = 'string' THEN 'PASSWORD ' || quote_literal(r->>'password') END))",
    "FROM jsonb_array_elements(:'d'::jsonb->'roles') r WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r->>'name')",
    String.raw`\gexec`,
    "SELECT format('GRANT %I TO %I%s', m->>'role', m->>'member', coalesce(' WITH ' || nullif(concat_ws(', ',",
    "  CASE WHEN (m->>'admin')::boolean THEN 'ADMIN OPTION' END,",
    "  'INHERIT ' || upper(m->>'inherit'),",
    "  CASE WHEN NOT (m->>'set')::boolean THEN 'SET FALSE' END), ''), ''))",
    "FROM jsonb_array_elements(:'d'::jsonb->'members') m",
    String.raw`\gexec`,
    `SELECT format(does, n) FROM jsonb_array_elements_text(coalesce(:'d'::jsonb->'passing', '[]')) n, unnest(ARRAY['CREATE ROLE %I', 'COMMENT ON ROLE %I IS ''${PUTS_ROWS}''']) does WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = n)`,
    String.raw`\gexec`,
    'COMMIT;',
  ]),
  // Apart, as no transaction may hold it.
  ...statements('make_database', [
    "SELECT format('CREATE DATABASE %I TEMPLATE template0 ENCODING %L LC_COLLATE %L LC_CTYPE %L', b->>'name', b->>'encoding', b->>'collate', b->>'ctype')",
    "FROM (SELECT :'d'::jsonb->'database' AS b) x WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = b->>'name')",
    String.raw`\gexec`,
  ]),
  // `forget_defaults <psql and its options>`: what was given on whatever is made
  // from now on. The load says it again, and until then nothing it makes may have
  // it: a second one would give what the first had not.
  'forget_defaults() {',
  `  "$@" -f /dev/fd/3 3<<'PSQL'`,
  ...DEFAULTS_GONE(),
  'PSQL',
  '}',
  // Of the database it is connected to, which may have another name.
  ...statements('set_access', [
    'BEGIN;',
    ...ACCESS_OF('current_database()'),
    'COMMIT;',
  ]),
  // Prints those that could not be set: a newer version may not know one any
  // more. With names in `only`, every other is left out, and printed too, and so
  // is what one of them names that is not here: it may be a word of anybody's.
  // With `later` nothing is set yet: what would be is kept with a role of that
  // name, for `settings_now`.
  ...statements('make_settings', [
    `SELECT set_config('flui.d', :'d', false), set_config('flui.only', :'only', false), set_config('flui.later', :'later', false) \\gset`,
    "DO $flui$ DECLARE x jsonb; there text; kept jsonb := '[]'; missed text[] := '{}'; is_part boolean; later text := current_setting('flui.later'); BEGIN",
    "  FOR x IN SELECT s FROM jsonb_array_elements(current_setting('flui.d')::jsonb->'settings') s LOOP BEGIN",
    "    IF current_setting('flui.only') <> '' THEN",
    "      IF NOT lower(x->>'name') = ANY (string_to_array(current_setting('flui.only'), ' ')) THEN RAISE EXCEPTION 'left out'; END IF;",
    "      IF lower(x->>'name') = 'default_text_search_config' THEN PERFORM (x->>'value')::regconfig; END IF;",
    "      IF lower(x->>'name') = 'search_path' AND x->>'value' <> '' THEN",
    `        SELECT string_agg(quote_ident(m), ', ' ORDER BY i) FILTER (WHERE is_here), bool_or(NOT is_here) INTO there, is_part FROM (SELECT m, i, m = '$user' OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = m) AS is_here FROM (${MEMBERS}) y) z;`,
    "        IF is_part THEN missed := missed || (x->>'name'); END IF;",
    '        IF there IS NULL THEN CONTINUE; END IF;',
    "        x := x || jsonb_build_object('value', there);",
    '      END IF;',
    '    END IF;',
    "    EXECUTE format('ALTER %s SET %I TO %s', CASE WHEN x->>'role' IS NULL THEN format('DATABASE %I', current_database())",
    "      WHEN (x->>'here')::boolean THEN format('ROLE %I IN DATABASE %I', x->>'role', current_database()) ELSE format('ROLE %I', x->>'role') END,",
    `      x->>'name', ${SET_TO});`,
    "    IF later <> '' THEN RAISE EXCEPTION USING ERRCODE = 'FLUI1'; END IF;",
    "  EXCEPTION WHEN SQLSTATE 'FLUI1' THEN kept := kept || jsonb_build_array(x || jsonb_build_object('role', (SELECT oid FROM pg_roles WHERE rolname = x->>'role')));",
    "    WHEN OTHERS THEN missed := missed || (x->>'name'); END;",
    '  END LOOP;',
    "  IF kept <> '[]' THEN EXECUTE format('CREATE ROLE %I', later);",
    "    EXECUTE format('COMMENT ON ROLE %I IS %L', later, jsonb_build_object('flui', 'later', 'database', current_database(), 'settings', kept)); END IF;",
    "  PERFORM set_config('flui.missed', array_to_string(ARRAY(SELECT DISTINCT translate(m, E'\\r\\n', '  ') FROM unnest(missed) m ORDER BY 1), ', '), false);",
    'END $flui$;',
    "SELECT current_setting('flui.missed');",
  ]),
  // `compute_views <psql and its options>`: those in `$VIEWS`, each as its
  // owner and with no more than they may see. Prints those that could not be.
  'compute_views() {',
  '  if [ -z "$VIEWS" ]; then return; fi',
  `  printf '%s' "$VIEWS" | PGCLIENTENCODING="\${IN:-UTF8}" "$@" -tA -f /dev/fd/3 3<<'PSQL'`,
  String.raw`\set d ` + '`cat`',
  `SELECT set_config('flui.d', :'d', false) \\gset`,
  `DO $flui$ DECLARE v record; again boolean := true; BEGIN`,
  '  WHILE again LOOP again := false;',
  `    FOR v IN SELECT format('%I.%I', n.nspname, c.relname) AS name ${NOT_COMPUTED} ORDER BY c.oid LOOP`,
  "      BEGIN EXECUTE 'REFRESH MATERIALIZED VIEW ' || v.name; again := true; EXCEPTION WHEN OTHERS THEN NULL; END;",
  '    END LOOP;',
  '  END LOOP;',
  'END $flui$;',
  `SELECT string_agg(x.name, ', ' ORDER BY x.name) FROM (SELECT translate(format('%I.%I', n.nspname, c.relname), E'\\r\\n', '  ') AS name ${NOT_COMPUTED}) x;`,
  'PSQL',
  '}',
  // `views_apart`: out of what `pg_restore -l` said, in `$LIST`, what computes
  // the materialized views, whose names go to `$VIEWS`. Computed on the way, one
  // its owner may not compute any more would stop all the rest.
  'views_apart() {',
  String.raw`  VIEWS=$(printf '%s\n' "$LIST" | sed -nE 's/^[0-9]+; [0-9]+ [0-9]+ MATERIALIZED VIEW DATA //p')`,
  String.raw`  LIST=$(printf '%s\n' "$LIST" | sed -E '/^[0-9]+; [0-9]+ [0-9]+ MATERIALIZED VIEW DATA /d')`,
  '}',
].join('\n');
