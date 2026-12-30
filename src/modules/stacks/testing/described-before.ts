/**
 * How 0.17.0-rc.1 to rc.9 wrote down the roles of a database, word for word:
 * their backups are still there, and are read.
 */

const PSQL =
  'psql -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=terse';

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

const LIST_SETTINGS =
  "('search_path', 'temp_tablespaces', 'session_preload_libraries', 'shared_preload_libraries', 'local_preload_libraries', 'unix_socket_directories')";

export const DESCRIBED_BEFORE = [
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
