/**
 * Which database of a Postgres server a dump holds, and what a server that
 * never had it needs before the dump can go back in.
 *
 * `POSTGRES_DB` names the database the image creates, not always the one the
 * application writes to: some create their own at first start, with their own
 * role. The server is asked instead, so a database installed long ago is
 * covered as it is.
 *
 * Every script here ends up in a Job's `command`, where `$$` is folded into
 * `$`: dollar quoting has to carry a tag.
 */

import type { PipeRead } from './logical-load.util';

const PSQL =
  'psql -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=terse';

/** Tables an extension brought along are not the application's data. */
export const USER_TABLES = [
  'user_tables() {',
  `  PGDATABASE="$1" ${PSQL} -tA <<'SQL'`,
  'SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace',
  "WHERE c.relkind IN ('r', 'p') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'",
  "AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e');",
  'SQL',
  '}',
].join('\n');

/** One name a line: a line break inside a name must not read as a second name. */
export const DATABASES = [
  'databases() {',
  `  PGDATABASE="$D" ${PSQL} -tA <<'SQL'`,
  String.raw`SELECT translate(datname, E'\r\n', '  ') FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname;`,
  'SQL',
  '}',
].join('\n');

/**
 * The declared database whenever it holds tables. Otherwise the only other one
 * that does; with several, a dump of any of them would pass for all of them.
 * A database that cannot be read counts as holding data.
 */
export const CHOOSE_DATABASE = [
  'DECLARED="$D"',
  'TABLES=$(user_tables "$DECLARED")',
  'LEFT_OUT=""',
  'OTHERS=0',
  'NAMES=$(databases)',
  'while IFS= read -r NAME; do',
  '  if [ -z "$NAME" ] || [ "$NAME" = "$DECLARED" ]; then continue; fi',
  '  COUNT=$(user_tables "$NAME") || COUNT=1',
  '  if [ "$COUNT" -eq 0 ]; then continue; fi',
  '  OTHERS=$((OTHERS + 1))',
  '  LEFT_OUT="${LEFT_OUT:+$LEFT_OUT, }$NAME"',
  '  if [ "$TABLES" -eq 0 ]; then D="$NAME"; FOUND="$COUNT"; fi',
  'done <<< "$NAMES"',
  'if [ "$TABLES" -eq 0 ] && [ "$OTHERS" -gt 1 ]; then',
  '  echo "The database $DECLARED holds no tables and the data is in several others ($LEFT_OUT). A backup holds one database, so none was taken. Back up its volume instead, which holds all of them, or set POSTGRES_DB to the database this backup should hold." >&2',
  '  exit 1',
  'fi',
  'if [ "$D" != "$DECLARED" ]; then TABLES="$FOUND"; LEFT_OUT=""; fi',
].join('\n');

/**
 * `kept`: every role the database needs. Those that own something in it, are
 * granted something or have settings of their own there, whoever reaches it as
 * a member of one of them, and the groups all of these belong to.
 */
const ROLES_OF_DATABASE = [
  'WITH RECURSIVE d AS (SELECT * FROM pg_database WHERE datname = current_database()),',
  'named AS (SELECT datdba AS oid FROM d',
  "  UNION SELECT s.refobjid FROM pg_shdepend s, d WHERE s.refclassid = 'pg_authid'::regclass",
  "    AND (s.dbid = d.oid OR (s.classid = 'pg_database'::regclass AND s.objid = d.oid))",
  '  UNION SELECT s.setrole FROM pg_db_role_setting s, d WHERE s.setdatabase = d.oid AND s.setrole <> 0),',
  'members AS (SELECT oid FROM named',
  '  UNION SELECT a.member FROM pg_auth_members a JOIN members ON a.roleid = members.oid),',
  'kept AS (SELECT oid FROM members',
  '  UNION SELECT a.roleid FROM pg_auth_members a JOIN kept ON a.member = kept.oid)',
].join('\n');

/** Stored already quoted as a list; as one literal it would become one name. */
const LIST_SETTINGS =
  "('search_path', 'temp_tablespaces', 'session_preload_libraries', 'shared_preload_libraries', 'local_preload_libraries', 'unix_socket_directories')";

/**
 * What recreates the database outside the dump: its roles with their password
 * verifiers and memberships, then the database, its owner, its grants and its
 * settings. An application that finds its role already there does not set its
 * password again, so a role without one would lock it out.
 */
export const DESCRIBE_DATABASE = [
  'describe_database() {',
  `  PGDATABASE="$1" ${PSQL} -tA <<'SQL'`,
  "SELECT '-- flui database: ' || current_database();",
  "SELECT 'SET client_min_messages = warning;';",
  ROLES_OF_DATABASE,
  "SELECT format('DO $flui$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = %L) THEN CREATE ROLE %I WITH %s; END IF; END $flui$;',",
  "  r.rolname, r.rolname, concat_ws(' ',",
  "    CASE WHEN r.rolcanlogin THEN 'LOGIN' ELSE 'NOLOGIN' END,",
  "    CASE WHEN r.rolsuper THEN 'SUPERUSER' END,",
  "    CASE WHEN r.rolcreatedb THEN 'CREATEDB' END,",
  "    CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END,",
  "    CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END,",
  "    CASE WHEN NOT r.rolinherit THEN 'NOINHERIT' END,",
  "    'PASSWORD ' || quote_literal(r.rolpassword)))",
  "FROM pg_authid r JOIN kept USING (oid) WHERE r.rolname <> current_user AND r.rolname !~ '^pg_';",
  // The two options PostgreSQL 16 added are written only when they are not
  // what a plain GRANT gives, and read so that older servers can answer.
  ROLES_OF_DATABASE,
  "SELECT format('GRANT %I TO %I%s;', g.rolname, m.rolname, coalesce(' WITH ' || nullif(concat_ws(', ',",
  "    CASE WHEN bool_or(a.admin_option) THEN 'ADMIN OPTION' END,",
  "    CASE WHEN bool_or((to_jsonb(a)->>'inherit_option')::boolean) <> m.rolinherit THEN 'INHERIT ' || upper((NOT m.rolinherit)::text) END,",
  "    CASE WHEN NOT bool_or((to_jsonb(a)->>'set_option')::boolean) THEN 'SET FALSE' END), ''), ''))",
  'FROM pg_auth_members a JOIN pg_roles g ON g.oid = a.roleid JOIN pg_roles m ON m.oid = a.member',
  "WHERE a.roleid IN (SELECT oid FROM kept) AND a.member IN (SELECT oid FROM kept) AND m.rolname !~ '^pg_'",
  'GROUP BY g.rolname, m.rolname, m.rolinherit ORDER BY g.rolname, m.rolname;',
  String.raw`SELECT format('SELECT %L WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = %L) \gexec',`,
  "  format('CREATE DATABASE %I TEMPLATE template0 ENCODING %L LC_COLLATE %L LC_CTYPE %L',",
  '    datname, pg_encoding_to_char(encoding), datcollate, datctype), datname)',
  'FROM pg_database WHERE datname = current_database();',
  "SELECT format('ALTER DATABASE %I OWNER TO %I;', datname, pg_get_userbyid(datdba))",
  'FROM pg_database WHERE datname = current_database();',
  // A new database lets everyone connect; one whose grants were changed says
  // itself who may, and listing its grants alone would leave that door open.
  "SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC;', datname)",
  'FROM pg_database WHERE datname = current_database() AND datacl IS NOT NULL;',
  "SELECT format('GRANT %s ON DATABASE %I TO %s%s;', a.privilege_type, d.datname,",
  "  CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END,",
  "  CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' END)",
  'FROM pg_database d, aclexplode(d.datacl) a WHERE d.datname = current_database();',
  ROLES_OF_DATABASE,
  "SELECT format('ALTER %s SET %I TO %s;',",
  "  CASE WHEN s.setrole = 0 THEN format('DATABASE %I', d.datname)",
  "    WHEN s.setdatabase = 0 THEN format('ROLE %I', pg_get_userbyid(s.setrole))",
  "    ELSE format('ROLE %I IN DATABASE %I', pg_get_userbyid(s.setrole), d.datname) END,",
  '  c.name,',
  `  CASE WHEN c.name IN ${LIST_SETTINGS} AND c.value NOT IN ('', '""') THEN c.value ELSE quote_literal(CASE WHEN c.value = '""' THEN '' ELSE c.value END) END)`,
  "FROM d, pg_db_role_setting s, unnest(s.setconfig) entry, LATERAL (SELECT split_part(entry, '=', 1) AS name, substr(entry, strpos(entry, '=') + 1) AS value) c",
  'WHERE s.setdatabase = d.oid OR (s.setdatabase = 0 AND s.setrole IN (SELECT oid FROM kept));',
  'SQL',
  '}',
].join('\n');

/** How many roles besides the user of the server the database needs. */
const MORE_ROLES = [
  'more_roles() {',
  `  PGDATABASE="$1" ${PSQL} -tA <<'SQL'`,
  ROLES_OF_DATABASE,
  "SELECT count(*) FROM pg_roles r JOIN kept USING (oid) WHERE r.rolname <> current_user AND r.rolname !~ '^pg_';",
  'SQL',
  '}',
].join('\n');

/**
 * Expects `$U`, `$D` and `$PGPASSWORD`; leaves the database to dump in `$D`.
 *
 * A name given to `-d` is read as a connection string when it looks like one,
 * and whoever names a database could then choose the server the password goes
 * to. `PGDATABASE` is only ever a name; `pg_restore` insists on `-d`, so there
 * the name is quoted inside a connection string of Flui's own.
 */
export const POSTGRES_DUMP = [
  USER_TABLES,
  DATABASES,
  DESCRIBE_DATABASE,
  MORE_ROLES,
  CHOOSE_DATABASE,
  'KEEP="--no-owner --no-acl"',
  'if [ "$D" != "$DECLARED" ]; then',
  '  KEEP=""',
  '  DESCRIPTION=$(describe_database "$D")',
  // Not every user may read the roles: a dump without them is still a dump.
  'elif [ "$(more_roles "$D" || echo 0)" -gt 0 ] && MORE=$(describe_database "$D"); then',
  '  KEEP=""',
  '  DESCRIPTION="$MORE"',
  'fi',
  `PGDATABASE="$D" pg_dump -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -Fc $KEEP | /flui/rclone rcat "$FLUI_REMOTE" --s3-no-check-bucket`,
  // After the dump, so that one that fails leaves no passwords behind.
  'if [ -n "${DESCRIPTION:-}" ]; then',
  String.raw`  printf '%s\n' "$DESCRIPTION" | /flui/rclone rcat "$FLUI_REMOTE_DATABASE" --s3-no-check-bucket`,
  'fi',
  'echo "FLUI_DUMP_DATABASE=$D"',
  'echo "FLUI_DUMP_TABLES=$TABLES"',
  `if HELD=$(PGDATABASE="$D" ${PSQL} -tA -c "SELECT pg_database_size(current_database())"); then echo "FLUI_DUMP_HELD=$HELD"; fi`,
  'if [ -n "$LEFT_OUT" ]; then echo "FLUI_DUMP_LEFT_OUT=$LEFT_OUT"; fi',
].join('\n');

/**
 * `server_sql <psql and its options>`: runs what it is given on stdin as SQL,
 * and nothing else. `psql` reads its own commands in a script, one of which
 * runs a program right there; as the value of a variable it reads none, and
 * the server refuses whatever is not SQL. All of it is one transaction.
 */
export const SERVER_SQL = [
  'server_sql() {',
  `  "$@" -f /dev/fd/3 3<<'PSQL'`,
  String.raw`\set sql ` + '`cat`',
  String.raw`SELECT :'sql' \gexec`,
  'PSQL',
  '}',
].join('\n');

/**
 * `make_database <psql and its options>`: what `describe_database` wrote, from
 * `$DESCRIPTION`. The database is made apart, as no transaction may hold it.
 */
export const MAKE_DATABASE = [
  SERVER_SQL,
  'described() {',
  String.raw`  printf '%s\n' "$DESCRIPTION" | awk -v part="$1" '`,
  '    BEGIN { at = "before" }',
  String.raw`    at == "before" && /^SELECT +E?\047CREATE DATABASE / { at = "database" }`,
  String.raw`    { ends = at == "database" && sub(/ \\gexec$/, "") }`,
  '    at == part { print }',
  '    ends { at = "after" }',
  "  '",
  '}',
  'make_database() {',
  '  described before | server_sql "$@" > /dev/null',
  '  MAKES=$(described database | server_sql "$@" -tA)',
  String.raw`  if [ -n "$MAKES" ]; then printf '%s\n' "$MAKES" | server_sql "$@" > /dev/null; fi`,
  '  described after | server_sql "$@" > /dev/null',
  '}',
].join('\n');

/**
 * With a description of the source's database, the dump goes back into that
 * database under its own owners. Without one, into the database this server
 * declares, owned by its user. `read`: how each of the two is read.
 */
export const postgresLoad = (read: {
  dump: PipeRead;
  description?: PipeRead;
}): string =>
  [
    USER_TABLES,
    'KEEP="--no-owner --no-acl"',
    ...(read.description
      ? [
          MAKE_DATABASE,
          `DESCRIPTION=$(cat ${read.description.pipe})`,
          read.description.whole,
          String.raw`SOURCE=$(printf '%s\n' "$DESCRIPTION" | sed -n '1s/^-- flui database: //p')`,
          'if [ -z "$SOURCE" ]; then echo "The backup does not say which database it holds." >&2; exit 1; fi',
          'export PGDATABASE="$D"',
          `make_database ${PSQL}`,
          'D="$SOURCE"',
          'KEEP=""',
          // The settings are already on the database, and one can make it read-only.
          'export PGOPTIONS="-c default_transaction_read_only=off"',
        ]
      : []),
    String.raw`NAME=$(printf '%s' "$D" | sed "s/[\\\\']/\\\\&/g")`,
    // Read to its end, or whoever sends the rest would take it for a failure.
    `{ pg_restore -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -d "dbname='$NAME'" --clean --if-exists --single-transaction --exit-on-error $KEEP || { ${read.dump.broke}; exit 1; }; cat > /dev/null; } < ${read.dump.pipe}`,
    read.dump.whole,
    'LOADED=$(user_tables "$D") || LOADED=""',
    'echo "FLUI_LOAD_TABLES=$LOADED"',
  ].join('\n');

export interface DumpContents {
  /** The database the dump holds. */
  database: string;
  /** How many of the application's tables it holds. */
  tables: number;
  /** What it took on the disk of the source. */
  bytes?: number;
  /** Databases of the same server that hold tables and are not in the dump. */
  leftOut?: string[];
}

/** What a dump job said it dumped; undefined when its log could not be read. */
export function dumpContentsFrom(logs: string): DumpContents | undefined {
  const read = (name: string) =>
    new RegExp(`^FLUI_DUMP_${name}=(.+)$`, 'm').exec(logs)?.[1].trim();
  const database = read('DATABASE');
  const tables = Number(read('TABLES') ?? Number.NaN);
  if (!database || !Number.isFinite(tables)) return undefined;
  const leftOut = read('LEFT_OUT')?.split(', ');
  const bytes = Number(read('HELD') ?? Number.NaN);
  return {
    database,
    tables,
    ...(Number.isFinite(bytes) ? { bytes } : {}),
    ...(leftOut ? { leftOut } : {}),
  };
}
