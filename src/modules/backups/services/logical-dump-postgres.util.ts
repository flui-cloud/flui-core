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

import {
  DESCRIBE_DATABASE,
  FROM_DESCRIPTION,
  MORE_ROLES,
  ONLY_ITS_OWN,
  PSQL,
} from './logical-dump-description.util';
import { whatWasDropped } from './logical-dump-load.util';
import {
  COUNT_TABLES,
  LOAD_AS_OWNERS,
  isUnknown,
} from './logical-load-owners.util';
import { IS_BESIDE, LOAD_BESIDE } from './logical-load-beside.util';
import { DEFAULTS_ASIDE } from './logical-load-defaults.util';
import type { PipeRead } from './logical-load.util';

export const USER_TABLES = [
  'user_tables() {',
  `  PGDATABASE="$1" ${PSQL} -tA <<'SQL'`,
  ...COUNT_TABLES,
  'SQL',
  '}',
].join('\n');

/** One name a line: a line break inside a name must not read as a second name. */
export const DATABASES = [
  'databases() {',
  `  PGDATABASE="$D" ${PSQL} -tA <<'SQL'`,
  `SELECT translate(datname, E'\\r\\n', '  ') FROM pg_database d WHERE datallowconn AND NOT datistemplate AND ${IS_BESIDE} IS NOT TRUE ORDER BY datname;`,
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
 * After `CHOOSE_DATABASE`: how `pg_dump` is to `$KEEP` who owns what, and in
 * `$DESCRIPTION` what recreates them, both only when the database needs it.
 */
export const DESCRIBE_ROLES = [
  DESCRIBE_DATABASE,
  MORE_ROLES,
  'KEEP="--no-owner --no-acl"',
  'if [ "$D" != "$DECLARED" ]; then',
  '  KEEP=""',
  '  DESCRIPTION=$(describe_database "$D")',
  // Not every user may read the roles: a dump without them is still a dump.
  'elif [ "$(more_roles "$D" || echo 0)" -gt 0 ] && MORE=$(describe_database "$D"); then',
  '  KEEP=""',
  '  DESCRIPTION="$MORE"',
  'fi',
].join('\n');

/** Its collections are listed in tables of the extension, which `pg_dump` leaves out without a word. */
export const NOT_DOCUMENTS = [
  `HAS=$(PGDATABASE="$D" ${PSQL} -tA -c "SELECT 1 FROM pg_extension WHERE extname = 'documentdb'") || HAS=""`,
  'if [ "$HAS" = 1 ]; then echo "This database has the DocumentDB extension, and a dump of it would not hold the names of its collections. Flui backs up its documents only when it runs the image postgres-documentdb. Back up its volume instead, with the database stopped." >&2; exit 1; fi',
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
  `export PGOPTIONS="${ONLY_ITS_OWN}"`,
  USER_TABLES,
  DATABASES,
  CHOOSE_DATABASE,
  NOT_DOCUMENTS,
  DESCRIBE_ROLES,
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

const ALONE_YET = 'still_alone || exit 1';
const NOT_LOADED = `${ALONE_YET}; exit 1`;

/**
 * With a description of the source's database, the dump goes back into that
 * database under its own owners, who put their rows in: beside it, and only when
 * there is nothing in it yet. Otherwise, and when they cannot, it goes in as it
 * did before that, in one transaction that drops what the dump names: `spare` is
 * the dump again, for that alone. Whoever uses one the application made signs in
 * with a role of it, so there they keep what is theirs; the one this server
 * declares becomes of its user, as it does without a description. `read`: how
 * each of them is read.
 */
export const postgresLoad = (read: {
  dump: PipeRead;
  description?: PipeRead;
  contents?: PipeRead;
  spare?: PipeRead;
  /** What to run whatever becomes of it. */
  ends?: string;
}): string => {
  const load = (from: PipeRead, failed: string, more: string, by = '') =>
    // Read to its end, or whoever sends the rest would take it for a failure.
    `{ ${by}pg_restore -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -d "dbname='$NAME'" --clean --if-exists --single-transaction --exit-on-error ${more} || { ${from.broke}; ${failed}; }; cat > /dev/null; } < ${from.pipe}`;
  const PLAIN = '--no-owner --no-acl';
  const quoted = String.raw`NAME=$(printf '%s' "$D" | sed "s/[\\\\']/\\\\&/g")`;
  return [
    USER_TABLES,
    // Its own settings may make it read-only, from the second time on already.
    `export PGOPTIONS="-c default_transaction_read_only=off ${ONLY_ITS_OWN}"`,
    ...(read.description
      ? [
          FROM_DESCRIPTION,
          LOAD_AS_OWNERS,
          LOAD_BESIDE,
          DEFAULTS_ASIDE,
          'L_HOST="$FLUI_DB_HOST"; L_PORT="$FLUI_DB_PORT"; L_USER="$U"; L_PASSWORD="$PGPASSWORD"; L_DB="$D"; L_MORE=""',
          // Without a way to tell, it goes on as one that is the only one.
          'if alone; then export PGAPPNAME="$ALONE"; elif [ -n "$ALONE" ]; then exit 1; else UNWATCHED=yes; fi',
          // A role goes once no database has something for it.
          `trap '{ given_again; L_DB="$D"; rows_gone; if [ -z "$STUCK" ]; then beside_gone; rows_gone; fi; leave; } > /dev/null 2>&1 || true; ${read.ends}' EXIT`,
          // One that stayed is no reason to leave what this one makes.
          'beside_gone || true; STUCK=""',
          'there_again "$D"',
          `DESCRIPTION=$(cat ${read.description.pipe})`,
          read.description.whole,
          'export PGDATABASE="$D"',
          'ROLES=yes; PLAIN=""; WHY=lost',
          `if read_description ${PSQL}; then SOURCE=$(described_database ${PSQL}); else`,
          String.raw`  SOURCE=$(printf '%s\n' "$DESCRIPTION" | sed -n '1s/^-- flui database: //p')`,
          '  ROLES=""; WHY=unread',
          'fi',
          ALONE_YET,
          'if [ -z "$SOURCE" ]; then echo "The backup does not say which database it holds." >&2; exit 1; fi',
          `LIST=$(pg_restore -l < ${read.contents.pipe}) || { ${read.contents.broke}; exit 1; }`,
          read.dump.comes,
          'views_apart',
          String.raw`LISTED=$(mktemp); printf '%s\n' "$LIST" > "$LISTED"`,
          'DECLARED="$D"',
          // `not_beside <why>`: neither beside it, nor under other owners in the declared one.
          'not_beside() { WHY="$1"; if [ "$SOURCE" = "$DECLARED" ]; then ROLES=""; else PLAIN=yes; fi; }',
          'if [ -z "$ROLES" ]; then :',
          `elif [ "$(${PSQL} -tA -c "SHOW is_superuser")" != on ]; then not_beside user`,
          'elif [ -n "$UNWATCHED" ]; then not_beside alone',
          'elif [ "$SOURCE" = "$D" ] && is_held "$D"; then not_beside held; fi',
          ALONE_YET,
          `if [ -n "$ROLES" ]; then make_roles ${PSQL} > /dev/null || { ROLES=""; WHY=roles; }; fi`,
          ALONE_YET,
          'if [ "$SOURCE" != "$D" ]; then',
          // Whoever uses it signs in with one of its roles.
          '  if [ -z "$ROLES" ]; then echo "The roles of the database $SOURCE could not be made." >&2; exit 1; fi',
          '  there_again "$SOURCE"',
          `  make_database ${PSQL} > /dev/null`,
          '  if [ -z "$PLAIN" ] && is_held "$SOURCE"; then not_beside held; fi',
          'fi',
          'D="$SOURCE"; L_DB="$D"',
          quoted,
          `started() { ${PSQL} -tA -c "SELECT pg_postmaster_start_time()"; }`,
          'STARTED=$(started)',
          'SAID=$(mktemp)',
          // Whoever cannot be reached now may have all of it later.
          `unless_unknown() { cat "$SAID" >&2; if ${isUnknown('$SAID')} || [ "$(started)" != "$STARTED" ]; then exit 1; fi; }`,
          'if [ -n "$ROLES" ] && [ -z "$PLAIN" ]; then',
          '  {',
          '    if ! { WHY=beside; beside "$D" && WHY=lost && L_DB="$BESIDE" && load_as_owners; } 2> "$SAID"; then',
          `      ${read.dump.broke}`,
          '      unless_unknown; not_beside "$WHY"',
          '    fi',
          '    cat > /dev/null',
          `  } < ${read.dump.pipe}`,
          `else cat ${read.dump.pipe} > /dev/null; fi`,
          read.dump.whole,
          'last() {',
          `  LEFT_VIEWS=$(compute_views ${PSQL}) || LEFT_VIEWS=unknown`,
          '  if [ "$PGDATABASE" = "$BESIDE" ]; then L_DB="$BESIDE" sets_nothing < /dev/null; fi',
          `  LEFT_SETTINGS=$(make_settings ${PSQL} -v only= -v later=) || LEFT_SETTINGS=unknown`,
          '}',
          'LEFT_ACCESS=""; LEFT_DEFAULTS=""',
          'if [ -n "$ROLES" ] && [ -z "$PLAIN" ]; then',
          '  export PGDATABASE="$BESIDE"; last',
          `  ACCESS="$DESCRIPTION"; if ! may_access ${PSQL} > /dev/null; then ACCESS="{}"; LEFT_ACCESS=lost; fi`,
          '  if ! swap "$D" 2> "$SAID"; then',
          '    if [ "$FOUND" = held ]; then not_beside held; else unless_unknown; not_beside place; fi',
          '  fi',
          'fi',
          'export PGDATABASE="$D"; L_DB="$D"',
          // Without the rights for it, nothing of a load is there either.
          'rows_gone logins > /dev/null || true; beside_gone || true',
          'if [ -n "$PLAIN" ]; then',
          // Those a dump grants something went with what was beside it.
          `  make_roles ${PSQL} > /dev/null || exit 1`,
          '  DEFAULTS=$(defaults_aside) || exit 1',
          `  ${load(read.spare, NOT_LOADED, '-L "$LISTED"', 'watched ')}`,
          `  ${read.spare.whole}`,
          '  as_given || LEFT_DEFAULTS=lost',
          '  last',
          `  LEFT_ACCESS=""; set_access ${PSQL} > /dev/null || LEFT_ACCESS=lost`,
          '  echo "FLUI_LOAD_ROWS=$WHY"',
          'elif [ -z "$ROLES" ]; then',
          '  if [ "$SOURCE" != "$DECLARED" ]; then exit 1; fi',
          `  ${load(read.spare, NOT_LOADED, PLAIN, 'watched ')}`,
          `  ${read.spare.whole}`,
          '  echo "FLUI_LOAD_ROLES=$WHY"',
          'fi',
          'if [ -n "$ROLES" ]; then',
          '  if [ -z "$PLAIN" ] && [ -n "$RAN" ]; then echo "FLUI_LOAD_RAN=$RAN"; fi',
          ...['VIEWS', 'ACCESS', 'DEFAULTS', 'SETTINGS'].map(
            (name) =>
              `  if [ -n "$LEFT_${name}" ]; then echo "FLUI_LOAD_${name}=$LEFT_${name}"; fi`,
          ),
          'fi',
          'if [ -n "$STUCK" ]; then echo "FLUI_LOAD_STUCK=$STUCK"; fi',
          ALONE_YET,
        ]
      : [quoted, load(read.dump, 'exit 1', PLAIN), read.dump.whole]),
    'LOADED=$(user_tables "$D") || LOADED=""',
    'echo "FLUI_LOAD_TABLES=$LOADED"',
  ].join('\n');
};

const MOST_NAMES = 8;
const WHYS: Record<string, string> = {
  held: 'the database already held something',
  unread: 'the backup does not say them in a way that can be read',
  user: 'the user of the server is not a superuser',
  alone: 'Flui could not make sure that no other restore was running',
  roles: 'the roles could not be made',
  beside: 'no database could be made to load it into first',
  place: 'what was loaded beside the database could not take its place',
  lost: 'the roles that own its tables could not put them in',
};

/** Of a load that went well, what is not as it was in the backup, in a sentence: names, no values. */
export function notLoaded(logs: string): string | null {
  const said = (name: string) =>
    new RegExp(`^FLUI_LOAD_${name}=(.+)$`, 'm').exec(logs)?.[1].trim();
  const why = (name: string) => WHYS[said(name) ?? ''] ?? WHYS.lost;
  const some = (name: string) => {
    const names = said(name)?.split(', ') ?? [];
    const more = names.length - MOST_NAMES;
    return `${names.slice(0, MOST_NAMES).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
  };
  const left = [
    ...(said('ROLES')
      ? [
          `its other roles, who owned what and what each could do were not brought back, because ${why('ROLES')}: all of it belongs to the user of the database, with whose rights its rows and checks went in`,
        ]
      : []),
    ...(said('ROWS')
      ? [
          `its rows and checks went in with the rights of the user of the server, because ${why('ROWS')}`,
        ]
      : []),
    ...(said('RAN')
      ? [
          `these rows and checks went in with the rights of the user of the server, because their owners could not: ${some('RAN')}`,
        ]
      : []),
    ...(said('ACCESS') ? ['who could connect to the database was lost'] : []),
    ...(said('DEFAULTS')
      ? ['who may use what is made there from now on was lost']
      : []),
    ...(said('VIEWS')
      ? [
          `these materialized views are empty until you run REFRESH MATERIALIZED VIEW, which their owners could not: ${some('VIEWS')}`,
        ]
      : []),
    ...(said('SETTINGS')
      ? [`these settings were lost: ${some('SETTINGS')}`]
      : []),
  ];
  const all = [
    ...(left.length
      ? [`Not everything is as it was in the backup: ${left.join('; ')}.`]
      : []),
    ...(said('STUCK')
      ? [
          `What a restore left on the server could not be removed and still takes up room: ${some('STUCK')}.`,
        ]
      : []),
  ];
  if (said('USERS')) {
    all.push(
      'The MongoDB users somebody made in it were not brought back. The one it was installed with signs in to all of it, and can make them again.',
    );
  }
  if (said('ACCOUNTS')) {
    all.push(
      `The views, triggers, procedures and events that run as these accounts do not work until the accounts are on the server: ${some('ACCOUNTS')}.`,
    );
  }
  const dropped = whatWasDropped(logs);
  if (dropped) all.push(dropped);
  return all.length ? all.join(' ') : null;
}

export interface DumpContents {
  /** The database the dump holds. */
  database: string;
  /** How many of the application's tables it holds. */
  tables: number;
  /** What it took on the disk of the source. */
  bytes?: number;
  /** Behind FerretDB, how many documents it holds; without it, a dump there has no name for any of them. */
  documents?: number;
  /** Over the most that was ever seen to come back. */
  isLarge?: true;
  /** Who signs in to it could not be read. */
  isWithoutUsers?: true;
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
  const documents = Number(read('DOCUMENTS') ?? Number.NaN);
  return {
    database,
    tables,
    ...(Number.isFinite(documents) ? { documents } : {}),
    ...(read('LARGE') ? { isLarge: true } : {}),
    ...(read('USERS') ? { isWithoutUsers: true } : {}),
    ...(Number.isFinite(bytes) ? { bytes } : {}),
    ...(leftOut ? { leftOut } : {}),
  };
}
