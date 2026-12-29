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
case " $* " in
  *" -f /dev/fd/3 "*) grep -q gexec /dev/fd/3 || exit 3 ;;
  *) printf '%s\n' "$sql" | sed -n 's/^\\!//p' | sh ;;
esac
db="$PGDATABASE"
case "$sql" in
  *"FROM pg_database WHERE datallowconn"*) cut -f1 "$STAND/databases" ;;
  *"FROM pg_roles r JOIN kept"*) cat "$STAND/roles" 2>/dev/null || echo 0 ;;
  *"count(*)"*)
    printf '%s\n' "$sql" > "$STAND/count.sql"
    [ ! -e "$STAND/refuses-$db" ] || { echo "permission denied" >&2; exit 2; }
    awk -F'\t' -v d="$db" '$1 == d { print $2 }' "$STAND/databases" ;;
  *"pg_shdepend"*)
    printf '%s\n' "$sql" > "$STAND/describe.sql"
    printf -- '-- flui database: %s\nCREATE-ROLES\n%s\n' "$db" "SELECT 'CREATE DATABASE zitadel' \gexec" ;;
  "SELECT 'CREATE DATABASE"*) echo 'CREATE DATABASE zitadel' ;;
  *) printf '%s\t%s\n' "$db" "$sql" >> "$STAND/ran" ;;
esac
`;
const PG_DUMP = String.raw`#!/usr/bin/env bash
echo "$PGDATABASE: $*" >> "$STAND/pg_dump"
[ ! -e "$STAND/dump-fails" ] || exit 1
printf dump
`;
const PG_RESTORE = String.raw`#!/usr/bin/env bash
cat >/dev/null
echo "$*" >> "$STAND/pg_restore"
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
    expect(read('database.sql')).toContain('-- flui database: zitadel');
    expect(read('database.sql')).toContain('CREATE-ROLES');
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
    expect(read('database.sql')).toContain('CREATE-ROLES');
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
    expect(described).toContain('quote_literal(r.rolpassword)');
    expect(described).toContain('OWNER TO %I');
    expect(described).toContain('JOIN members ON a.roleid = members.oid');
    expect(described).toContain("'GRANT %I TO %I%s;'");
    expect(described).toContain('REVOKE ALL ON DATABASE %I FROM PUBLIC;');
    expect(described).toContain("'ALTER %s SET %I TO %s;'");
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
    expect(read('ran')).toContain('postgres\t-- flui database: zitadel');
    expect(read('ran')).toContain('postgres\tCREATE DATABASE zitadel');
    expect(read('pg_restore')).toContain("-d dbname='zitadel'");
    expect(read('pg_restore')).not.toContain('--no-owner');
    expect(read('pg_restore')).not.toContain('--no-acl');
    expect(stdout).toContain('FLUI_LOAD_TABLES=144');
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
    expect(read('ran')).toBe('');
  });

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

  it('never writes a double dollar, which the cluster would fold into one', () => {
    for (const script of [
      dumpScript(DumpFamily.POSTGRES),
      loadScript(DumpFamily.POSTGRES, true),
      loadScript(DumpFamily.MARIADB),
      fetchScript(loadFetches(DumpFamily.POSTGRES, true)),
    ]) {
      expect(script).not.toContain('$$');
    }
  });
});
