/**
 * A view, a trigger, a procedure or an event of MariaDB runs as its definer, an
 * account of the server a dump names and does not hold. What is written here of
 * those accounts has `|` between its fields, and every name as hexadecimal: no
 * name is ever read as anything else.
 */

/** `name` and `host` of an account written as one. */
export const PARTS = (who: string) =>
  `LEFT(${who}, CHAR_LENGTH(${who}) - CHAR_LENGTH(SUBSTRING_INDEX(${who}, '@', -1)) - 1) AS name, SUBSTRING_INDEX(${who}, '@', -1) AS host`;

/** Names a server tells apart by their capitals too, unless it is set not to. */
const EXACT = (name: string) =>
  `BINARY IF(@@lower_case_table_names = 0, ${name}, LOWER(${name}))`;
const HERE = (column: string) => `${EXACT(column)} = ${EXACT('DATABASE()')}`;

/** Told apart by their bytes: two names may differ in no more than a capital. */
const DEFINERS = [
  'WITH w AS (',
  `  SELECT ${PARTS('d.who')} FROM (SELECT DISTINCT CONVERT(UNHEX(h) USING utf8mb4) COLLATE utf8mb4_bin AS who FROM (`,
  `    SELECT HEX(definer) AS h FROM information_schema.views WHERE table_schema = DATABASE() AND ${HERE('table_schema')}`,
  `    UNION SELECT HEX(definer) FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND ${HERE('trigger_schema')}`,
  `    UNION SELECT HEX(definer) FROM information_schema.routines WHERE routine_schema = DATABASE() AND ${HERE('routine_schema')}`,
  `    UNION SELECT HEX(definer) FROM information_schema.events WHERE event_schema = DATABASE() AND ${HERE('event_schema')}`,
  "  ) x WHERE h <> '') d",
  ')',
].join('\n');

/** What may be given on one database; the rest is on the whole server. */
const OF_A_DATABASE = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'CREATE',
  'DROP',
  'REFERENCES',
  'INDEX',
  'ALTER',
  'CREATE TEMPORARY TABLES',
  'LOCK TABLES',
  'EXECUTE',
  'CREATE VIEW',
  'SHOW VIEW',
  'CREATE ROUTINE',
  'ALTER ROUTINE',
  'SHOW CREATE ROUTINE',
  'EVENT',
  'TRIGGER',
  'DELETE HISTORY',
  'DELETE VERSIONING ROWS',
]
  .map((p) => `'${p}'`)
  .join(', ');

const GRANTEE = `CONVERT(CONCAT('''', w.name, '''@''', w.host, '''') USING utf8mb4) COLLATE utf8mb4_bin`;
const LINE = (kind: string, ...more: string[]) =>
  `SELECT CONCAT_WS('|', '${kind}', HEX(w.name), HEX(w.host)${more.map((m) => `, ${m}`).join('')})`;
const WITH_PATTERN = String.raw`REGEXP '(^|[^\\\\])[%_]'`;
const GIVEN = `GROUP_CONCAT(DISTINCT p.privilege_type SEPARATOR ', ')`;

/**
 * `$DEFINERS_SQL`: one `name|host` a line. `$RIGHTS_SQL`, for root alone, what
 * each may do in this database: `is` or `gone`, as it is there or not, then
 * `db`, `table`, `column` and `routine`; `less` when it may do something to the
 * whole server, or in another database, besides. What it may do by a role is not
 * in it: MariaDB leaves that out for a definer.
 */
export const DEFINERS_OF_DATABASE = [
  `DEFINERS_SQL=$(cat <<'SQL'`,
  "SET SESSION sql_mode = '';",
  DEFINERS,
  `SELECT CONCAT(HEX(name), '|', HEX(host)) FROM w ORDER BY 1`,
  'SQL',
  ')',
  `RIGHTS_SQL=$(cat <<'SQL'`,
  "SET SESSION sql_mode = '';",
  DEFINERS,
  `SELECT CONCAT_WS('|', IF(EXISTS (SELECT 1 FROM mysql.user u WHERE BINARY u.User = BINARY w.name AND u.Host = w.host), 'is', 'gone'), HEX(w.name), HEX(w.host)) FROM w`,
  `UNION ALL ${LINE('less')} FROM w WHERE EXISTS (SELECT 1 FROM information_schema.user_privileges p WHERE p.grantee = ${GRANTEE} AND p.privilege_type NOT IN ('USAGE', ${OF_A_DATABASE}))`,
  `  OR EXISTS (SELECT 1 FROM information_schema.schema_privileges p WHERE p.grantee = ${GRANTEE} AND p.privilege_type <> 'USAGE' AND REPLACE(${EXACT('p.table_schema')}, CHAR(92), '') <> REPLACE(${EXACT('DATABASE()')}, CHAR(92), ''))`,
  `UNION ALL ${LINE('db', GIVEN)} FROM w JOIN (`,
  // Of several names that take it in, the server goes by the nearest alone.
  `  SELECT s.grantee, s.privilege_type FROM information_schema.schema_privileges s WHERE BINARY s.table_schema = BINARY (SELECT x.table_schema FROM information_schema.schema_privileges x WHERE BINARY x.grantee = BINARY s.grantee AND ${EXACT('DATABASE()')} LIKE ${EXACT('x.table_schema')} ORDER BY x.table_schema ${WITH_PATTERN}, LENGTH(x.table_schema) DESC LIMIT 1)`,
  `  UNION ALL SELECT grantee, privilege_type FROM information_schema.user_privileges`,
  `) p ON p.grantee = ${GRANTEE} WHERE p.privilege_type IN (${OF_A_DATABASE}) GROUP BY w.name, w.host`,
  `UNION ALL ${LINE('table', GIVEN, 'HEX(p.table_name)')} FROM w JOIN information_schema.table_privileges p ON p.grantee = ${GRANTEE}`,
  `  JOIN information_schema.tables t ON ${HERE('t.table_schema')} AND ${EXACT('t.table_name')} = ${EXACT('p.table_name')}`,
  `  WHERE ${HERE('p.table_schema')} AND p.privilege_type <> 'USAGE' GROUP BY w.name, w.host, BINARY p.table_name`,
  `UNION ALL ${LINE('column', 'p.privilege_type', 'HEX(p.table_name)', 'HEX(p.column_name)')} FROM w JOIN information_schema.column_privileges p ON p.grantee = ${GRANTEE}`,
  `  JOIN information_schema.columns c ON ${HERE('c.table_schema')} AND ${EXACT('c.table_name')} = ${EXACT('p.table_name')} AND BINARY LOWER(c.column_name) = BINARY LOWER(p.column_name)`,
  `  WHERE ${HERE('p.table_schema')}`,
  `UNION ALL ${LINE('routine', `UPPER(TRIM(BOTH ',' FROM REPLACE(CONCAT(',', p.Proc_priv, ','), ',Grant,', ',')))`, 'HEX(p.Routine_name)', 'UPPER(p.Routine_type)')} FROM w JOIN mysql.procs_priv p ON BINARY p.User = BINARY w.name AND p.Host = w.host`,
  `  JOIN information_schema.routines r ON ${HERE('r.routine_schema')} AND r.routine_name = p.Routine_name AND r.routine_type = p.Routine_type`,
  `  WHERE ${HERE('p.Db')} AND p.Proc_priv NOT IN ('', 'Grant')`,
  'SQL',
  ')',
].join('\n');

/**
 * `may_dump <command that asks>`: what besides triggers whoever is not root can
 * dump, in `$EXTRA`, and in `$OTHERS` the definers that are not themselves,
 * whose things nobody but root can make again.
 */
export const DUMPS_ITS_OWN = [
  'may_dump() {',
  '  OTHERS=""',
  '  if [ "$U" = root ]; then return; fi',
  `  ME=$("$@" "SELECT CONCAT(HEX(name), '|', HEX(host)) FROM (SELECT ${PARTS('CURRENT_USER()')}) x")`,
  '  OTHERS=$("$@" "$DEFINERS_SQL")',
  '  OTHERS=$(grep -vxF "$ME" <<< "$OTHERS" | grep . || true)',
  '  EXTRA="--triggers"',
  '  if [ -n "$OTHERS" ]; then return; fi',
  `  if [ "$("$@" "SELECT COUNT(*) FROM information_schema.routines WHERE routine_schema = DATABASE() AND ${HERE('routine_schema')}")" -gt 0 ]; then EXTRA="$EXTRA --routines"; fi`,
  `  if [ "$("$@" "SELECT COUNT(*) FROM information_schema.events WHERE event_schema = DATABASE() AND ${HERE('event_schema')}")" -gt 0 ]; then EXTRA="$EXTRA --events"; fi`,
  '}',
].join('\n');

/** `named <command that asks>`: the accounts on stdin, as somebody reads them. */
export const NAMED = [
  'named() {',
  '  ALL=""',
  `  while IFS='|' read -r A B; do`,
  `    if [ -n "$A$B" ]; then ALL="\${ALL:+$ALL UNION ALL }SELECT x'$A' AS u, x'$B' AS h"; fi`,
  '  done',
  '  if [ -z "$ALL" ]; then return; fi',
  String.raw`  "$@" "SELECT GROUP_CONCAT('\"', REPLACE(REPLACE(CONVERT(u USING utf8mb4), CHAR(10), ' '), CHAR(13), ' '), IF(h = '', '', CONCAT('@', CONVERT(h USING utf8mb4))), '\"' SEPARATOR ', ') FROM ($ALL) n"`,
  '}',
].join('\n');

/**
 * `keep_rights <command that stores stdin>`: beside a dump, what whoever copies
 * it needs of those accounts, asked with `ask_rights`. No dump fails for it.
 */
export const KEEP_RIGHTS = [
  'keep_rights() {',
  '  if [ "$U" != root ]; then return; fi',
  '  RIGHTS=$(ask_rights "$RIGHTS_SQL") || return 0',
  '  if [ -n "$RIGHTS" ]; then printf "%s\\n" "$RIGHTS" | "$@" || true; fi',
  '}',
].join('\n');
