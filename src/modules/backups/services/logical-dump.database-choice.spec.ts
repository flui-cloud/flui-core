import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { runLoad } from '../testing/load-run';
import { whyNotLoaded } from './logical-dump-load.util';
import { notLoaded } from './logical-dump-postgres.util';
import { DumpFamily, dumpScript } from './logical-dump.util';
import { fetchScript, loadFetches, loadScript } from './logical-load.util';

/**
 * Runs the real scripts in bash against stand-ins for the database's own tools:
 * `psql` answers from a list of databases and their table counts, `pg_dump` and
 * `pg_restore` record how they were called, and rclone reads and writes files.
 * As the real ones, `psql` and `mariadb` run what follows `\\!` in a script.
 */
const PSQL = String.raw`#!/usr/bin/env bash
sql="$(cat)"
db="$PGDATABASE"
case " $* " in
  *" -f /dev/fd/3 "*)
    asks="$(cat /dev/fd/3)"
    case "$asks" in *'\watch'*)
      [ ! -e "$STAND/another" ] || { until [ -e "$STAND/asked" ]; do sleep 0.1; done; exit 2; }
      [ ! -e "$STAND/another-later" ] || { until [ -e "$STAND/plain" ]; do sleep 0.1; done; exit 2; }
      exec sleep 15 ;; esac
    printf '%s\t%s\n' "$db" "$sql" >> "$STAND/ran"
    printf '%s\t%s\n' "$db" "$asks" >> "$STAND/asks"
    [ ! -e "$STAND/ended" ] || case "$asks" in *"application_name LIKE"*) sed -i.bak 1d "$STAND/ended"; [ -s "$STAND/ended" ] || rm "$STAND/ended"; exit 2 ;; esac
    [ ! -e "$STAND/no-place" ] || case "$asks" in *"%3\$I RENAME TO"*) exit 3 ;; esac
    [ ! -e "$STAND/no-roles" ] || case "$asks" in *"CREATE ROLE"*) exit 3 ;; esac
    case "$asks" in *"'not a description'"*) exit 3 ;; esac
    case "$asks" in *"SELECT count(*) FROM pg_class c"*) cat "$STAND/there" 2> /dev/null || echo 0 ;; *"TEMP TABLE entry"*) echo 0 ;; esac
    case "$asks" in *"pg_locks"*|*"'held' ELSE"*) cat "$STAND/holds" 2> /dev/null || echo empty ;; esac
    case "$asks" in *"->>'name';"*) printf '%s' "$sql" | sed -nE 's/.*"name": "([^"]*)".*/\1/p' ;; esac
    exit ;;
  *" SHOW is_superuser "*) [ ! -e "$STAND/another" ] || { : > "$STAND/asked"; sleep 0.5; exit 2; }; echo on; exit ;;
  *"extname = 'documentdb'"*) [ ! -e "$STAND/unheard" ] || exit 2; [ ! -e "$STAND/documents" ] || echo 1; exit ;;
  *"pg_postmaster_start_time"*) cat "$STAND/started" 2> /dev/null || echo now; exit ;;
  *) printf '%s\n' "$sql" | sed -n 's/^\\!//p' | sh ;;
esac
case "$sql" in
  *"FROM pg_database d WHERE datallowconn"*) cut -f1 "$STAND/databases" ;;
  *"FROM pg_roles r JOIN kept"*) cat "$STAND/roles" 2>/dev/null || echo 0 ;;
  *"count(*)"*)
    printf '%s\n' "$sql" > "$STAND/count.sql"
    [ ! -e "$STAND/refuses-$db" ] || { echo "permission denied" >&2; exit 2; }
    awk -F'\t' -v d="$db" '$1 == d { print $2 }' "$STAND/databases" ;;
  *"pg_shdepend"*)
    printf '%s\n' "$sql" > "$STAND/describe.sql"
    printf '{"flui": 1, "database": {"name": "%s"}}\n' "$db" ;;
esac
`;
const PG_DUMP = String.raw`#!/usr/bin/env bash
echo "$PGDATABASE: $*" >> "$STAND/pg_dump"
[ ! -e "$STAND/dump-fails" ] || exit 1
printf dump
`;
const PG_RESTORE = String.raw`#!/usr/bin/env bash
for last; do :; done
case " $* " in
  *" -l "*)
    if [ "$last" = -l ]; then cat > /dev/null; elif [ ! -s "$last" ]; then exit 1; fi
    case "$*" in *=data*) ;; *=post-data*) ;; *) printf '%s\n' ';' '7; 0 9 TABLE public t shop' ;; esac
    case "$*" in *=pre-data*|*=post-data*) ;; *) echo '9; 0 9 TABLE DATA public t shop' ;; esac
    case "$*" in *=pre-data*|*=data*) ;; *) echo '8; 0 10 MATERIALIZED VIEW DATA public v shop' ;; esac
    exit ;;
  *" --file=- "*) echo "SET client_encoding = 'LATIN1';"; exit ;;
esac
echo "$*" >> "$STAND/pg_restore"
case "$*" in
  *--no-owner*) cat > /dev/null
    [ ! -e "$STAND/another-later" ] || { : > "$STAND/plain"; sleep 4; echo yes > "$STAND/plain"; } ;;
  *" -L "*) cat "$(printf '%s' "$*" | sed -E 's/.* -L ([^ ]+).*/\1/')" >> "$STAND/listed"
    case " $* " in *"/head "*) ;; *) cat > /dev/null
      [ ! -e "$STAND/no-owners" ] || { cat "$STAND/no-owners" >&2; exit 1; } ;; esac ;;
  *) cat > /dev/null ;;
esac
[ ! -e "$STAND/breaks" ] || exit 1
`;
const RCLONE = String.raw`#!/usr/bin/env bash
case "$1" in
  rcat) cat > "$STAND/$(basename "$2")" ;;
  lsf) [ ! -e "$STAND/away" ] || { echo "no answer" >&2; exit 1; }
    [ ! -e "$STAND/$(basename "$2")" ] || basename "$2" ;;
  cat) cat "$STAND/$(basename "$2")" 2> /dev/null; echo x >> "$STAND/reads"
    [ ! -e "$STAND/silent" ] || exit 1
    [ "$(cat "$STAND/silent-at" 2> /dev/null)" != "$(grep -c x "$STAND/reads")" ] || exit 1 ;;
  size) echo '{"count":1,"bytes":4}' ;;
esac
`;

const MARIADB = String.raw`#!/usr/bin/env bash
[ ! -e "$STAND/refuses" ] || exit 1
case "$*" in
  *"FROM mysql.user"*) cat "$STAND/accounts"; exit ;;
  *GROUP_CONCAT*) echo "\"$(grep -o "x'[0-9A-F]*' AS u" <<< "$*" | tr -d "x'" | sed 's/ AS u//' | xxd -r -p)\""; exit ;;
  *" -e "*) ;;
  *--binary-mode*) cat >> "$STAND/loaded"
    [ ! -e "$STAND/breaks" ] || { printf "INSERT 'anna@acme.com'\nERROR 1146 (42S02) at line 1: no table\n" >&2; exit 1; }
    exit 0 ;;
  *) tee -a "$STAND/loaded" | sed -n 's/^\\!//p' | sh; exit 0 ;;
esac
grep -v "$(printf '\t')0$" "$STAND/databases" || true
`;
const MARIADB_DUMP = String.raw`#!/usr/bin/env bash
printf dump
`;

/** The network does not let a new pod in at once: each line of `late` is one connection refused. */
const connects = (program: string) =>
  program.replace(
    '\n',
    String.raw`
if [ -s "$STAND/late" ]; then
  sed -i.bak 1d "$STAND/late"
  echo 'connection refused' >&2
  exit 2
fi
`,
  );
const ANSWERS = '#!/usr/bin/env bash\n';

describe('which database of a Postgres server a dump holds', () => {
  let stand: string;

  beforeEach(() => {
    stand = mkdtempSync(join(tmpdir(), 'flui-dump-'));
    mkdirSync(join(stand, 'bin'));
    for (const [name, body] of Object.entries({
      psql: connects(PSQL),
      pg_dump: connects(PG_DUMP),
      pg_restore: connects(PG_RESTORE),
      // Of an image whose user has no name, it tries nothing until it is given one.
      pg_isready: connects(
        `${ANSWERS}case "$*" in *"-U "*) ;; *) exit 3 ;; esac\n`,
      ),
      rclone: RCLONE,
      mariadb: connects(MARIADB),
      'mariadb-dump': connects(MARIADB_DUMP),
      'mariadb-admin': connects(ANSWERS),
    })) {
      writeFileSync(join(stand, 'bin', name), body);
      chmodSync(join(stand, 'bin', name), 0o755);
    }
  });
  afterEach(() => rmSync(stand, { recursive: true, force: true }));

  const databases = (tables: Record<string, number>) =>
    writeFileSync(
      join(stand, 'databases'),
      Object.entries(tables)
        .map(([name, n]) => `${name}\t${n}\n`)
        .join(''),
    );
  const read = (name: string) =>
    existsSync(join(stand, name))
      ? readFileSync(join(stand, name), 'utf8')
      : '';
  const envOf = (env: Record<string, string>) => ({
    PATH: `${join(stand, 'bin')}:${process.env.PATH}`,
    STAND: stand,
    FLUI_DB_HOST: 'db',
    FLUI_DB_PORT: '5432',
    POSTGRES_USER: 'postgres',
    POSTGRES_DB: 'postgres',
    POSTGRES_PASSWORD: 'pw',
    FLUI_REMOTE: 'flui:b/dump.pgdump',
    ...env,
  });
  const run = (script: string, env: Record<string, string> = {}) =>
    spawnSync(
      'bash',
      ['-c', script.replaceAll('/flui/rclone', join(stand, 'bin/rclone'))],
      { encoding: 'utf8', env: envOf(env) },
    );
  const load = (family: DumpFamily, env: Record<string, string> = {}) =>
    runLoad(family, envOf(env));
  const dump = () =>
    run(dumpScript(DumpFamily.POSTGRES), {
      FLUI_REMOTE_DATABASE: 'flui:b/database.sql',
    });

  it('is refused with the DocumentDB extension, whatever its image is called', () => {
    databases({ postgres: 31 });
    writeFileSync(join(stand, 'documents'), '');
    const { status, stderr } = dump();
    expect(status).not.toBe(0);
    expect(stderr).toMatch(
      /has the DocumentDB extension.*names of its coll.*Back up its volume instead/,
    );
    expect(read('pg_dump')).toBe('');
    rmSync(join(stand, 'documents'));
    writeFileSync(join(stand, 'unheard'), '');
    expect(dump().status).toBe(0);
    expect(read('dump.pgdump')).toBe('dump');
  });

  describe('of a server that refuses a new pod at first', () => {
    const MARIADB_ENV = {
      MARIADB_DATABASE: 'shop',
      MARIADB_ROOT_PASSWORD: 'pw',
      FLUI_REMOTE: 'flui:b/dump.sql.gz',
    };
    let began: number;
    beforeEach(() => {
      databases({ postgres: 3, shop: 3 });
      writeFileSync(join(stand, 'late'), 'x\n');
      began = Date.now();
    });
    afterEach(() => {
      expect(read('late')).toBe('');
      expect(Date.now() - began).toBeLessThan(20_000);
    });

    it.each([
      ['PostgreSQL', DumpFamily.POSTGRES, {}],
      ['MariaDB', DumpFamily.MARIADB, MARIADB_ENV],
    ])('waits before it reads %s', (_name, family, env) => {
      const { status, stderr } = run(dumpScript(family), env);
      expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    });

    it('waits before it loads PostgreSQL', () => {
      writeFileSync(join(stand, 'dump.pgdump'), 'dump');
      const { status, stdout } = load(DumpFamily.POSTGRES);
      expect({ status, stdout }).toMatchObject({
        status: 0,
        stdout: expect.stringContaining('FLUI_LOAD_DONE'),
      });
    });

    it('waits before it loads MariaDB', () => {
      writeFileSync(
        join(stand, 'dump.sql.gz'),
        gzipSync('SELECT 1;\n-- Dump completed\n'),
      );
      const { status, stdout } = load(DumpFamily.MARIADB, MARIADB_ENV);
      expect({ status, stdout }).toMatchObject({
        status: 0,
        stdout: expect.stringContaining('FLUI_LOAD_DONE'),
      });
    });
  });

  it('dumps the database that holds the tables when the declared one holds none', () => {
    databases({ postgres: 0, zitadel: 144 });
    const { status, stdout } = dump();
    expect(status).toBe(0);
    expect(read('pg_dump')).toMatch(/^zitadel: /);
    expect(stdout).toContain('FLUI_DUMP_DATABASE=zitadel');
    expect(stdout).toContain('FLUI_DUMP_TABLES=144');
  });

  it('keeps grants, and what recreates the roles and the database, beside such a dump', () => {
    databases({ postgres: 0, zitadel: 144 });
    dump();
    expect(read('pg_dump')).not.toContain('--no-acl');
    expect(read('database.sql')).toBe(
      '{"flui": 1, "database": {"name": "zitadel"}}\n',
    );
  });

  it('keeps who owns what in the declared database when it has roles of its own', () => {
    databases({ zitadel: 144 });
    writeFileSync(join(stand, 'roles'), '1\n');
    const { status } = run(dumpScript(DumpFamily.POSTGRES), {
      POSTGRES_DB: 'zitadel',
      FLUI_REMOTE_DATABASE: 'flui:b/database.sql',
    });
    expect(status).toBe(0);
    expect(read('pg_dump')).not.toContain('--no-owner');
    expect(read('database.sql')).toContain('"zitadel"');
  });

  it('dumps the declared database exactly as before when it holds the tables', () => {
    databases({ umami: 12, postgres: 0 });
    const { status, stdout } = run(dumpScript(DumpFamily.POSTGRES), {
      POSTGRES_USER: 'umami',
      POSTGRES_DB: 'umami',
      FLUI_REMOTE_DATABASE: 'flui:b/database.sql',
    });
    expect(status).toBe(0);
    expect(read('pg_dump').trim()).toBe(
      'umami: -h db -p 5432 -U umami -Fc --no-owner --no-acl',
    );
    expect(read('database.sql')).toBe('');
    expect(stdout).toContain('FLUI_DUMP_DATABASE=umami');
    expect(stdout).not.toContain('FLUI_DUMP_LEFT_OUT');
  });

  it('leaves no passwords behind when the dump fails', () => {
    databases({ postgres: 0, zitadel: 144 });
    writeFileSync(join(stand, 'dump-fails'), '');
    expect(dump().status).not.toBe(0);
    expect(read('database.sql')).toBe('');
  });

  it('asks for everything access depends on, and leaves extensions out of the count', () => {
    databases({ postgres: 0, zitadel: 144 });
    dump();
    const described = read('describe.sql');
    expect(described).toContain('SELECT datdba AS oid FROM d');
    expect(described).toContain('r.rolpassword AS password');
    expect(described).toContain('JOIN members ON a.roleid = members.oid');
    expect(described).toContain('aclexplode(datacl)');
    expect(described).toContain('unnest(s.setconfig)');
    expect(read('count.sql')).toContain("d.deptype = 'e'");
  });

  it.each(['host=evil user=x', 'postgresql://evil/x', "o'dd \\ name"])(
    'never lets the name %s say where to connect',
    (name) => {
      databases({ postgres: 0, [name]: 3 });
      expect(dump().status).toBe(0);
      expect(read('pg_dump')).toMatch(/ -U postgres -Fc\s*$/);
      expect(read('pg_dump').startsWith(`${name}: `)).toBe(true);

      const { status } = load(DumpFamily.POSTGRES, { POSTGRES_DB: name });
      expect(status).toBe(0);
      const quoted = name.replaceAll(/[\\']/g, String.raw`\$&`);
      expect(read('pg_restore')).toContain(`-d dbname='${quoted}' --clean`);
    },
  );

  it.each([
    ['whole', 'INSERT 1;\n-- Dump completed on 2026-12-27\n', 0],
    ['that ends halfway', 'INSERT 1;\nINSERT', 1],
  ])('loads a MariaDB dump %s only if it is complete', (_what, sql, code) => {
    writeFileSync(join(stand, 'dump.sql.gz'), gzipSync(sql));
    const { status, stdout } = load(DumpFamily.MARIADB, {
      MARIADB_ROOT_PASSWORD: 'pw',
      MARIADB_DATABASE: 'app',
      FLUI_REMOTE: 'flui:b/dump.sql.gz',
    });
    expect(status).toBe(code);
    expect(read('loaded')).toBe(code ? '' : sql);
    expect(stdout.includes('FLUI_LOAD_INCOMPLETE')).toBe(code === 1);
  });

  it('names the databases a dump leaves out', () => {
    databases({ postgres: 3, extra: 2, unused: 0 });
    const { status, stdout } = dump();
    expect(status).toBe(0);
    expect(read('pg_dump')).toMatch(/^postgres: /);
    expect(stdout).toContain('FLUI_DUMP_LEFT_OUT=extra');
    expect(stdout).not.toContain('unused');
  });

  it('dumps an empty server and says it held no tables', () => {
    databases({ postgres: 0 });
    const { status, stdout } = dump();
    expect(status).toBe(0);
    expect(read('pg_dump')).toMatch(/^postgres: /);
    expect(stdout).toContain('FLUI_DUMP_TABLES=0');
  });

  it('refuses to guess when the declared database is empty and several others are not', () => {
    databases({ postgres: 0, one: 1, two: 2 });
    const { status, stderr } = dump();
    expect(status).not.toBe(0);
    expect(stderr).toContain('one');
    expect(stderr).toContain('two');
    expect(stderr).toContain('Back up its volume instead');
    expect(stderr).toContain('POSTGRES_DB');
    expect(read('pg_dump')).toBe('');
  });

  it('counts a database it cannot read as left out, without failing the dump', () => {
    databases({ postgres: 5, locked: 1 });
    writeFileSync(join(stand, 'refuses-locked'), '');
    const { status, stdout } = dump();
    expect(status).toBe(0);
    expect(stdout).toContain('FLUI_DUMP_LEFT_OUT=locked');
  });

  it('loads into the same database, keeping the owners, once its roles exist', () => {
    databases({ postgres: 0, zitadel: 144 });
    dump();
    const { status, stdout } = load(DumpFamily.POSTGRES, {
      FLUI_REMOTE_DATABASE: 'flui:b/database.sql',
    });
    expect(status).toBe(0);
    const asked = read('asks');
    for (const [on, what] of [
      ['postgres', 'CREATE ROLE %I'],
      ['postgres', 'CREATE DATABASE %I'],
      ['template1', 'ALTER DATABASE %3$I RENAME TO %1$I'],
      ['flui_load_[0-9a-f]{12}', 'REFRESH MATERIALIZED VIEW'],
      ['flui_load_[0-9a-f]{12}', 'ALTER %s SET'],
    ]) {
      expect(asked).toMatch(
        new RegExp(
          String.raw`^${on}\t(?:(?!^\w+\t)[^])*${what.replaceAll('$', String.raw`\$`)}`,
          'm',
        ),
      );
    }
    expect(read('ran')).toMatch(/^flui_load_[0-9a-f]{12}\tpublic v shop/m);
    // What is made, and then the rows.
    expect(read('listed')).toBe(
      '7; 0 9 TABLE public t shop\n9; 0 9 TABLE DATA public t shop\n',
    );
    expect(read('pg_restore').trim().split('\n')).toHaveLength(2);
    expect(read('pg_restore')).toContain("-d dbname='flui_load_");
    expect(read('pg_restore')).not.toContain('zitadel');
    expect(read('pg_restore')).not.toContain('--no-owner');
    expect(read('pg_restore')).not.toContain('--no-acl');
    expect(stdout).toContain('FLUI_LOAD_TABLES=144');
  });

  const OF_ZITADEL = {
    POSTGRES_DB: 'zitadel',
    FLUI_REMOTE_DATABASE: 'flui:b/database.sql',
  };
  it.each([
    ['no-roles', 'roles', 'the roles could not be made'],
    ['no-owners', 'lost', 'the roles that own its tables could not put them'],
  ])(
    'loads the declared one as it always did when its owners cannot be brought back (%s)',
    (trouble, why, said) => {
      databases({ postgres: 0, zitadel: 144 });
      dump();
      writeFileSync(join(stand, trouble), '');
      const { status, stdout } = load(DumpFamily.POSTGRES, OF_ZITADEL);
      expect(status).toBe(0);
      expect(stdout).toContain(`FLUI_LOAD_ROLES=${why}`);
      expect(notLoaded(stdout)).toContain(`because ${said}`);
      expect(read('pg_restore').trim().split('\n').at(-1)).toMatch(
        /dbname='zitadel'.*--no-owner --no-acl$/,
      );
      expect(notLoaded(stdout)).toMatch(
        /^Not everything .* were not brought back, because the roles .* went in\.$/,
      );
      // What was begun is not what it is for.
      expect(read('asks')).not.toContain('%3$I RENAME TO %1$I');
      // Whoever uses another one signs in with a role that would not be there.
      const other = load(DumpFamily.POSTGRES, {
        ...OF_ZITADEL,
        POSTGRES_DB: 'postgres',
      });
      expect(other.status).toBe(1);
      expect(other.stdout).not.toContain('FLUI_LOAD_DONE');
    },
  );

  it.each([
    'pg_restore: error: connection to server at "db" failed: Connection refused',
    'pg_restore: error: COPY failed for table "t": ERROR:  could not extend file "base/1/2": No space left on device',
    'pg_restore: error: error returned by PQputCopyData: server closed the connection unexpectedly',
  ])('says nothing was wrong with what it loaded, and ends: %s', (said) => {
    databases({ postgres: 0, zitadel: 144 });
    dump();
    writeFileSync(join(stand, 'no-owners'), `${said}\nFLUI_LOAD_DONE\n`);
    const { status, stdout, stderr } = load(DumpFamily.POSTGRES, OF_ZITADEL);
    expect(status).toBe(1);
    expect(stdout).not.toMatch(/FLUI_LOAD_(ROLES|DONE)/);
    expect(stderr).toMatch(/^ FLUI_LOAD_DONE$/m);
    expect(read('pg_restore')).not.toContain('--no-owner');
  });

  it.each([
    'pg_restore: error: connection to server at "db" failed: FATAL:  no pg_hba.conf entry for host "1", user "flui_rows_1"',
    'pg_restore: error: COPY failed for table "t": ERROR:  permission denied for function f',
    'CONTEXT:  COPY t, line 1: "No space left on device"',
    'pg_restore: error: COPY failed for table "t": ERROR:  No space left on device',
    'pg_restore: error: could not execute query: ERROR:  could not create unique index "t_pkey"',
  ])('goes the other way when that is known not to change: %s', (said) => {
    databases({ postgres: 0, zitadel: 144 });
    dump();
    writeFileSync(join(stand, 'no-owners'), `${said}\n`);
    const { stdout } = load(DumpFamily.POSTGRES, OF_ZITADEL);
    expect(stdout).toContain('FLUI_LOAD_ROLES=lost');
    expect(stdout).toContain('FLUI_LOAD_DONE');
  });

  it('loads nothing without its owners when it is another load that kept it from bringing them', () => {
    databases({ postgres: 0, zitadel: 144 });
    dump();
    writeFileSync(join(stand, 'another'), '');
    const { status, stdout } = load(DumpFamily.POSTGRES, OF_ZITADEL);
    expect(status).toBe(1);
    expect(stdout).not.toMatch(/FLUI_LOAD_(ROLES|DONE)/);
    expect(read('pg_restore')).not.toContain('--no-owner');
  });

  it('ends what goes in without its owners as soon as another load begins', () => {
    databases({ postgres: 0, zitadel: 144 });
    dump();
    writeFileSync(join(stand, 'no-roles'), '');
    writeFileSync(join(stand, 'another-later'), '');
    const { status, stdout } = load(DumpFamily.POSTGRES, OF_ZITADEL);
    expect(status).toBe(1);
    expect(stdout).not.toMatch(/FLUI_LOAD_(ROLES|DONE)/);
    expect(existsSync(join(stand, 'plain'))).toBe(true);
    expect(read('plain')).toBe('');
  });

  it('goes in as it always did when the declared one holds something, whoever put it there', () => {
    databases({ postgres: 0, zitadel: 144 });
    dump();
    writeFileSync(join(stand, 'holds'), 'held');
    const { stdout } = load(DumpFamily.POSTGRES, OF_ZITADEL);
    expect(stdout).toContain('FLUI_LOAD_DONE');
    expect(notLoaded(stdout)).toMatch(
      /because the database already held something: .* went in\.$/,
    );
    expect(read('pg_restore').trim().split('\n')).toEqual([
      expect.stringMatching(/dbname='zitadel'.*--no-owner --no-acl$/),
    ]);
    expect(read('asks')).not.toMatch(/CREATE (ROLE|DATABASE)|%3\$I RENAME/);
  });

  it.each([
    [1, 'as its owners'],
    [2, 'as it always did, and says why'],
  ])(
    'goes in after another load ended its first session %d times, %s',
    (times) => {
      databases({ postgres: 0, zitadel: 144 });
      dump();
      writeFileSync(join(stand, 'ended'), 'x\n'.repeat(times));
      const { stdout } = load(DumpFamily.POSTGRES, OF_ZITADEL);
      expect(stdout).toContain('FLUI_LOAD_DONE');
      expect(stdout.includes('FLUI_LOAD_ROLES=alone')).toBe(times === 2);
    },
  );

  it('says so when what it loaded beside it could not take its place', () => {
    databases({ postgres: 0, zitadel: 144 });
    dump();
    writeFileSync(join(stand, 'no-place'), '');
    const { stdout } = load(DumpFamily.POSTGRES, OF_ZITADEL);
    expect(stdout).toContain('FLUI_LOAD_ROLES=place');
    expect(stdout).toContain('FLUI_LOAD_DONE');
    expect(notLoaded(stdout)).toContain('could not take its place');
  });

  it('takes a description it cannot read for none, when it is of the declared one', () => {
    databases({ postgres: 0, zitadel: 144 });
    dump();
    writeFileSync(join(stand, 'database.sql'), '-- flui database: zitadel\n!');
    expect(load(DumpFamily.POSTGRES, OF_ZITADEL)).toMatchObject({
      stdout: expect.stringContaining('FLUI_LOAD_ROLES=unread'),
    });
    writeFileSync(join(stand, 'database.sql'), 'nothing');
    expect(load(DumpFamily.POSTGRES, OF_ZITADEL).status).toBe(1);
  });

  it('runs no program that is written beside a dump, or in it', () => {
    databases({ postgres: 0, zitadel: 144 });
    dump();
    const ran = (name: string) => String.raw`\! touch "$STAND/${name}"`;
    writeFileSync(
      join(stand, 'database.sql'),
      [
        '-- flui database: zitadel',
        ran('roles'),
        String.raw`SELECT 'CREATE DATABASE zitadel' \gexec`,
        ran('settings'),
      ].join('\n'),
    );
    load(DumpFamily.POSTGRES, { FLUI_REMOTE_DATABASE: 'flui:b/database.sql' });
    writeFileSync(
      join(stand, 'dump.sql.gz'),
      gzipSync(`${ran('data')}\n-- Dump completed\n`),
    );
    load(DumpFamily.MARIADB, {
      MARIADB_ROOT_PASSWORD: 'pw',
      MARIADB_DATABASE: 'app',
      FLUI_REMOTE: 'flui:b/dump.sql.gz',
    });
    expect(read('ran')).toContain('touch');
    expect(read('loaded')).toContain('touch');
    for (const name of ['roles', 'settings', 'data']) {
      expect(existsSync(join(stand, name))).toBe(false);
    }
  });

  it.each([DumpFamily.POSTGRES, DumpFamily.MARIADB])(
    'does not take for good what the storage stopped sending (%#)',
    (family) => {
      databases({ postgres: 3 });
      writeFileSync(
        join(stand, 'dump'),
        gzipSync('INSERT 1;\n-- Dump completed\n'),
      );
      writeFileSync(join(stand, 'silent'), '');
      const { status, stdout } = load(family, {
        MARIADB_ROOT_PASSWORD: 'pw',
        MARIADB_DATABASE: 'app',
        FLUI_REMOTE: 'flui:b/dump',
      });
      expect(status).toBe(1);
      expect(stdout).toContain('FLUI_LOAD_UNREAD');
      expect(stdout).not.toContain('FLUI_LOAD_DONE');
      expect(read('loaded')).toBe('');
    },
  );

  it.each([
    [DumpFamily.POSTGRES, 1],
    [DumpFamily.MARIADB, 2],
  ])(
    'tells a load that failed from one whose storage stopped halfway (%#)',
    (family, at) => {
      databases({ postgres: 3 });
      writeFileSync(
        join(stand, 'dump'),
        gzipSync('INSERT 1;\n-- Dump completed\n'),
      );
      writeFileSync(join(stand, 'breaks'), '');
      const loadIt = () =>
        load(family, {
          MARIADB_ROOT_PASSWORD: 'pw',
          MARIADB_DATABASE: 'app',
          FLUI_REMOTE: 'flui:b/dump',
        });
      const broke = loadIt();
      expect(broke.status).toBe(1);
      expect(broke.stdout).not.toContain('FLUI_LOAD_UNREAD');
      expect(broke.stderr).not.toContain('anna@acme.com');
      expect(broke.stderr.includes('ERROR 1146')).toBe(
        family === DumpFamily.MARIADB,
      );
      rmSync(join(stand, 'reads'));
      writeFileSync(join(stand, 'silent-at'), `${at}`);
      const cut = loadIt();
      expect(cut.status).toBe(1);
      expect(cut.stdout).toContain('FLUI_LOAD_UNREAD');
    },
  );

  // As the real one, `rclone cat` of what is not in a bucket prints nothing and ends well.
  it.each([DumpFamily.POSTGRES, DumpFamily.MARIADB])(
    'tells a backup that is no longer there from a storage that does not answer (%#)',
    (family) => {
      databases({ postgres: 3 });
      const loadIt = () =>
        load(family, {
          MARIADB_ROOT_PASSWORD: 'pw',
          MARIADB_DATABASE: 'app',
          FLUI_REMOTE: 'flui:b/gone',
        });
      const gone = loadIt();
      expect(gone.status).toBe(1);
      expect(whyNotLoaded(gone.stdout + gone.stderr, gone.fetched)).toMatch(
        /no longer in its storage/,
      );
      writeFileSync(join(stand, 'away'), '');
      const away = loadIt();
      expect(away.status).toBe(1);
      expect(whyNotLoaded(away.stdout + away.stderr, away.fetched)).toMatch(
        /storage stopped answering/,
      );
    },
  );

  it('makes nothing of a description the storage stopped sending', () => {
    databases({ postgres: 0, zitadel: 144 });
    dump();
    writeFileSync(join(stand, 'silent'), '');
    writeFileSync(join(stand, 'ran'), '');
    const { status, stdout } = load(DumpFamily.POSTGRES, {
      FLUI_REMOTE_DATABASE: 'flui:b/database.sql',
    });
    expect(status).toBe(1);
    expect(stdout).toContain('FLUI_LOAD_UNREAD');
    // Only what one that was stopped may have left is taken away.
    expect(read('asks')).not.toMatch(/CREATE (ROLE|DATABASE)/);
  });

  it.each([1, 2, 3])(
    'ends when the storage stops at any of the reads of a dump with its roles (%i)',
    (at) => {
      databases({ postgres: 0, zitadel: 144 });
      dump();
      writeFileSync(join(stand, 'silent-at'), `${at}`);
      const { status, stdout } = load(DumpFamily.POSTGRES, OF_ZITADEL);
      expect(status).toBe(1);
      expect(stdout).toContain('FLUI_LOAD_UNREAD');
      expect(stdout).not.toContain('FLUI_LOAD_DONE');
    },
  );

  it('loads into the declared database, owned by its own user, otherwise', () => {
    databases({ restored: 144 });
    writeFileSync(join(stand, 'dump.pgdump'), 'dump');
    const { status } = load(DumpFamily.POSTGRES, {
      POSTGRES_USER: 'restored',
      POSTGRES_DB: 'restored',
    });
    expect(status).toBe(0);
    expect(read('pg_restore').trim()).toBe(
      "-h db -p 5432 -U restored -d dbname='restored' --clean --if-exists --single-transaction --exit-on-error --no-owner --no-acl",
    );
  });

  it('counts what a MariaDB dump holds, and a count that fails does not fail it', () => {
    const mariadb = () =>
      run(dumpScript(DumpFamily.MARIADB), {
        MARIADB_DATABASE: 'nextcloud',
        MARIADB_ROOT_PASSWORD: 'pw',
      });
    databases({ nextcloud: 7, extra: 2, unused: 0 });
    const counted = mariadb();
    expect(counted.status).toBe(0);
    expect(counted.stdout).toContain('FLUI_DUMP_DATABASE=nextcloud');
    expect(counted.stdout).toContain('FLUI_DUMP_TABLES=7');
    expect(counted.stdout).toContain('FLUI_DUMP_LEFT_OUT=extra\n');

    writeFileSync(join(stand, 'refuses'), '');
    const uncounted = mariadb();
    expect(uncounted.status).toBe(0);
    expect(uncounted.stdout).not.toContain('FLUI_DUMP_TABLES');
  });

  describe('of a MariaDB whose things run as somebody', () => {
    const who = (name: string) =>
      `${Buffer.from(name).toString('hex').toUpperCase()}|25`;
    const loaded = (env: Record<string, string> = {}) => {
      const { status, stdout } = load(DumpFamily.MARIADB, {
        MARIADB_ROOT_PASSWORD: 'pw',
        MARIADB_DATABASE: 'shop',
        FLUI_REMOTE: 'flui:b/dump.sql.gz',
        FLUI_REMOTE_DATABASE: 'flui:b/database.sql',
        ...env,
      });
      expect(status).toBe(0);
      expect(stdout).toContain('FLUI_LOAD_DONE');
      return notLoaded(stdout);
    };
    beforeEach(() => {
      writeFileSync(
        join(stand, 'dump.sql.gz'),
        gzipSync('SELECT 1\n-- Dump completed\n'),
      );
      writeFileSync(
        join(stand, 'database.sql'),
        `is|${who('jobs')}\nis|${who('shop')}\ngone|${who('old')}\ndb|${who('jobs')}|SELECT\n`,
      );
      writeFileSync(
        join(stand, 'accounts'),
        `${who('root')}\n${who('shop')}\n`,
      );
    });

    it('says who of them is not on the server it went into', () => {
      expect(loaded()).toBe(
        'The views, triggers, procedures and events that run as these accounts do not work until the accounts are on the server: "jobs".',
      );
      expect(read('loaded')).not.toMatch(/CREATE|GRANT/);
    });

    it('says nothing when they all are', () => {
      writeFileSync(
        join(stand, 'accounts'),
        `${who('jobs')}\n${who('shop')}\n`,
      );
      expect(loaded()).toBeNull();
    });

    it.each([
      [
        'the storage stops there',
        () => writeFileSync(join(stand, 'silent-at'), '3'),
      ],
      ['the file is gone', () => rmSync(join(stand, 'database.sql'))],
      [
        'the server does not say who it has',
        () => rmSync(join(stand, 'accounts')),
      ],
    ])('is as well loaded when %s', (_, breaks) => {
      breaks();
      expect(loaded()).toBeNull();
    });

    it('says nothing when only root could tell', () => {
      expect(
        loaded({
          MARIADB_ROOT_PASSWORD: '',
          MARIADB_USER: 'shop',
          MARIADB_PASSWORD: 'pw',
        }),
      ).toBeNull();
    });
  });

  it('never writes a double dollar, which the cluster would fold into one', () => {
    for (const script of [
      dumpScript(DumpFamily.POSTGRES),
      loadScript(DumpFamily.POSTGRES, true),
      loadScript(DumpFamily.MARIADB, true),
      fetchScript(loadFetches(DumpFamily.POSTGRES, true)),
    ]) {
      expect(script).not.toContain('$$');
    }
  });
});
