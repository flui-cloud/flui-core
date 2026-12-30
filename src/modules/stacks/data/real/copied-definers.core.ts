import {
  DEFINERS_OF_DATABASE,
  NAMED,
  PARTS,
} from '../../../backups/services/logical-dump-mariadb.util';

const text = (hex: string) => `CONVERT(x'${hex}' USING utf8mb4)`;
const TICK = 'CHAR(96 USING utf8mb4)';
const name = (hex: string) =>
  `CONCAT(${TICK}, REPLACE(${text(hex)}, ${TICK}, REPEAT(${TICK}, 2)), ${TICK})`;
/** A role has no host. */
const WHO = `QUOTE(${text('$A')}), IF('$B' = '', '', CONCAT('@', QUOTE(${text('$B')})))`;
/** The name of a database is a pattern there. */
const PATTERN = ['CHAR(92 USING utf8mb4)', "'_'", "'%'"].reduce(
  (all, c) => `REPLACE(${all}, ${c}, CONCAT(CHAR(92 USING utf8mb4), ${c}))`,
  'DATABASE()',
);
const THIS_DATABASE = `${TICK}, REPLACE(${PATTERN}, ${TICK}, REPEAT(${TICK}, 2)), ${TICK}, '.*'`;
const run = (...parts: string[]) =>
  `EXECUTE IMMEDIATE CONCAT(${parts.join(', ')});`;
const grant = (what: string, on: string) =>
  run(`'GRANT ${what} ON '`, on, `' TO '`, WHO);

/** Where a dump names a definer: the start of a line no row of the data can be. */
const NAMES_IT = String.raw`^(/\*!50013 |/\*!50003 CREATE\*/ /\*!50017 |/\*!50106 CREATE\*/ /\*!50117 |/\*!50001 CREATE ALGORITHM=[A-Z]+ |CREATE )DEFINER=`;

/**
 * The accounts the things of a MariaDB database run as, brought into the server
 * of a copy: with what they may do in that database, and closed to everybody.
 * Expects `tell <options>` there and, in `$RIGHTS`, what `$RIGHTS_SQL` answered
 * on the original, empty when nobody could ask it. Only root makes accounts.
 */
export const COPIED_DEFINERS = [
  DEFINERS_OF_DATABASE,
  NAMED,
  'asks_there() { tell -e "$1"; }',
  // Nothing else may end up in a statement.
  'only_rights() { grep -E "^(is|gone|less|db|table|column|routine)[|][0-9A-F]*[|][0-9A-F]*([|][A-Z ,]+([|][0-9A-F]+([|][0-9A-Z ]+)?)?)?$" || true; }',
  // `said_of <what>`: of `$A` and `$B`.
  `said_of() { grep -qxF "$1|$A|$B" <<< "$RIGHTS"; }`,
  // `renames <user of the applications of the original>`: theirs is, in the copy,
  // of who they sign in as there.
  'renames() {',
  '  RENAME=""',
  '  if [ -z "${FLUI_TO_APP:-}" ] || [ -z "$1" ] || [ "$1" = root ] || [ "$1" = "$FLUI_TO_APP" ]; then return; fi',
  "  TICK='`'",
  `  AT=$(cat <<'SED'`,
  NAMES_IT,
  'SED',
  '  )',
  "  literally() { sed 's/[][\\.*^$(){}?+|#]/\\\\&/g'; }",
  "  OLD=$(printf '%s' \"$1\" | sed 's/`/``/g' | literally)",
  // As what was made under ANSI_QUOTES has it.
  `  QUOTED=$(printf '%s' "$1" | sed 's/"/""/g' | literally)`,
  "  NEW=$(printf '%s' \"$FLUI_TO_APP\" | sed -e 's/`/``/g' -e 's/[\\&#]/\\\\&/g')",
  '  NEW="DEFINER=$TICK$NEW$TICK@$TICK%$TICK"',
  '  RENAME="s#$AT$TICK$OLD$TICK@$TICK%$TICK([ *])#\\1$NEW\\2#;s#$AT\\"$QUOTED\\"@\\"%\\"([ *])#\\1$NEW\\2#"',
  '}',
  'renamed() { if [ -n "$RENAME" ]; then LC_ALL=C sed -E "$RENAME"; else cat; fi; }',
  // Whoever is not root sees nobody but themselves.
  'accounts_there() {',
  `  if [ "$FLUI_TO_USER" = root ]; then THERE=$(asks_there "SELECT CONCAT(HEX(User), '|', HEX(Host)) FROM mysql.user"); return; fi`,
  `  THERE=$(asks_there "SELECT CONCAT(HEX(name), '|', HEX(host)) FROM (SELECT ${PARTS('CURRENT_USER()')}) x")`,
  '}',
  // `take_definers <user of the applications of the original>`: before the load.
  'take_definers() {',
  '  RIGHTS=$(only_rights <<< "$RIGHTS")',
  '  MADE=""; MAKES=""',
  '  renames "$1"',
  '  accounts_there',
  `  THEIRS=""; if [ -n "$RENAME" ]; then THEIRS="$(printf '%s' "$1" | od -An -v -tx1 | tr -d ' \\n' | tr a-f A-F)|25"; fi`,
  `  while IFS='|' read -r KIND A B; do`,
  '    if [ "$KIND" != is ] || [ "$A|$B" = "$THEIRS" ] || grep -qxF "$A|$B" <<< "$THERE"; then continue; fi',
  `    MADE="$MADE$A|$B"$'\\n'`,
  `    if [ -n "$B" ]; then MAKES="$MAKES ${run(`'CREATE USER '`, WHO, `' IDENTIFIED VIA mysql_native_password USING ''invalid'' ACCOUNT LOCK'`)}"; else MAKES="$MAKES ${run(`'CREATE ROLE '`, WHO)}"; fi`,
  '  done <<< "$RIGHTS"',
  '  if [ -n "$MADE" ] && [ "$FLUI_TO_USER" != root ]; then refuse "definers $(named asks_there <<< "$MADE")"; fi',
  '  give db',
  '}',
  // `give <kinds>`: the rights on what is there by now.
  'give() {',
  `  while IFS='|' read -r KIND A B WHAT ON OF; do`,
  '    case " $* " in *" $KIND "*) ;; *) continue ;; esac',
  '    if ! grep -qxF "$A|$B" <<< "$MADE"; then continue; fi',
  '    case "$KIND" in',
  `      db) MAKES="$MAKES ${grant('$WHAT', THIS_DATABASE)}" ;;`,
  `      table) MAKES="$MAKES ${grant('$WHAT', name('$ON'))}" ;;`,
  `      column) MAKES="$MAKES ${run(`'GRANT $WHAT ('`, name('$OF'), `') ON '`, name('$ON'), `' TO '`, WHO)}" ;;`,
  `      routine) MAKES="$MAKES ${run(`'GRANT $WHAT ON $OF '`, name('$ON'), `' TO '`, WHO)}" ;;`,
  '    esac',
  '  done <<< "$RIGHTS"',
  '  if [ -n "$MAKES" ]; then',
  `    printf "SET SESSION sql_mode = '';%s\\n" "$MAKES" | tell > /dev/null || refuse "accounts $(named asks_there <<< "$MADE")"`,
  '  fi',
  '  MAKES=""',
  '}',
  // `settle_definers`: once all of it is in, the copy is asked who it needs.
  'settle_definers() {',
  '  if [ "$FLUI_TO_USER" != root ]; then return; fi',
  '  give table column routine',
  '  accounts_there',
  '  NEEDED=$(asks_there "$DEFINERS_SQL")',
  '  GONE=""; UNKNOWN=""; MISSED=""; LESS=""',
  `  while IFS='|' read -r A B; do`,
  '    if [ -z "$A$B" ]; then continue; fi',
  `    if grep -qxF "$A|$B" <<< "$THERE"; then`,
  `      if said_of less && grep -qxF "$A|$B" <<< "$MADE"; then LESS="$LESS$A|$B"$'\\n'; fi`,
  `    elif said_of gone; then GONE="$GONE$A|$B"$'\\n'`,
  `    elif said_of is; then MISSED="$MISSED$A|$B"$'\\n'`,
  `    else UNKNOWN="$UNKNOWN$A|$B"$'\\n'; fi`,
  '  done <<< "$NEEDED"',
  '  if [ -n "$MISSED" ]; then refuse "accounts $(named asks_there <<< "$MISSED")"; fi',
  // A role is nobody to sign in as.
  `  CLOSED=$(grep '|.' <<< "$MADE" || true)`,
  '  for WHICH in CLOSED GONE UNKNOWN LESS; do',
  '    if [ -n "${!WHICH}" ]; then echo "FLUI_COPY_$WHICH=$(named asks_there <<< "${!WHICH}")"; fi',
  '  done',
  '}',
].join('\n');
