/* eslint-disable sonarjs/publicly-writable-directories --
   The paths are inside a container, or of the test alone. */
import { spawnSync } from 'node:child_process';
import { DumpFamily, dumpScript } from './logical-dump.util';
import { fetchScript, loadFetches, loadScript } from './logical-load.util';

/**
 * The real scripts against a real server, for what a stand-in cannot prove:
 * that PostgreSQL accepts the SQL and gives back the same roles and access.
 *
 *   podman run -d --name flui-dump-test -e POSTGRES_PASSWORD=pw docker.io/library/postgres:17-alpine
 *   FLUI_TEST_POSTGRES=flui-dump-test pnpm exec jest logical-dump.postgres
 */
const CONTAINER = process.env.FLUI_TEST_POSTGRES;
const ifPostgres = CONTAINER ? describe : describe.skip;

const RCLONE = `#!/bin/sh
case "$1" in
  rcat) cat > "/tmp/store/$(basename "$2")" ;;
  cat) cat "/tmp/store/$(basename "$2")" ;;
  lsf) basename "$2" ;;
  size) echo '{"count":1,"bytes":4}' ;;
esac
`;

function inside(command: string[], input = '', env: string[] = []) {
  return spawnSync(
    process.env.FLUI_TEST_CONTAINER_TOOL ?? 'podman',
    ['exec', '-i', ...env.flatMap((e) => ['-e', e]), CONTAINER!, ...command],
    { input, encoding: 'utf8' },
  );
}

function sql(text: string, database = 'postgres', user = 'postgres'): string {
  const run = inside(
    [
      'psql',
      '-h',
      '127.0.0.1',
      '-U',
      user,
      '-X',
      '-q',
      '-tA',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    text,
    ['PGPASSWORD=pw', `PGDATABASE=${database}`],
  );
  if (run.status !== 0) throw new Error(run.stderr);
  return run.stdout.trim();
}

const job = (script: string, more: string[] = []) =>
  inside(['bash', '-c', script.replaceAll('/flui/rclone', '/tmp/rclone')], '', [
    'FLUI_DB_HOST=127.0.0.1',
    'FLUI_DB_PORT=5432',
    'POSTGRES_USER=postgres',
    'POSTGRES_DB=postgres',
    'POSTGRES_PASSWORD=pw',
    'FLUI_REMOTE=flui:b/dump.pgdump',
    ...more,
  ]);
const WITH_DATABASE = ['FLUI_REMOTE_DATABASE=flui:b/database.sql'];
const dump = () => job(dumpScript(DumpFamily.POSTGRES), WITH_DATABASE);
/** Both sides of a load, in the one container there is. */
const load = (declared = 'postgres') =>
  job(
    `rm -rf /pipe /ended; mkdir /pipe /ended
PATH="/tmp:$PATH" sh -c "$FETCH" & F=$!
bash -c "$LOAD"; L=$?
wait $F && exit $L`,
    [
      ...WITH_DATABASE,
      `POSTGRES_DB=${declared}`,
      // Not where the other tests of the container keep theirs, as another user.
      `FETCH=${fetchScript(loadFetches(DumpFamily.POSTGRES, true)).replaceAll('/tmp/said', '/pipe/said')}`,
      `LOAD=${loadScript(DumpFamily.POSTGRES, true)}`,
    ],
  );
const stored = (name: string) =>
  inside(['cat', `/tmp/store/${name}`]).stdout.trim();

const ROLES = ['app_user', 'reader', 'team', 'org', 'auditor', 'stranger'];

/** Everything the application's access depends on, as the server reports it. */
const STATE = `
SELECT 'role', rolname, rolcanlogin, rolinherit, rolpassword FROM pg_authid WHERE rolname !~ '^pg_' AND rolname <> 'postgres' ORDER BY 2;
SELECT 'member', roleid::regrole, member::regrole, admin_option, to_jsonb(m)->>'inherit_option', to_jsonb(m)->>'set_option' FROM pg_auth_members m WHERE member::regrole::text !~ '^pg_' ORDER BY roleid::regrole::text, member::regrole::text;
SELECT 'db', datname, datdba::regrole, (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(datacl) a) FROM pg_database WHERE datname = current_database();
SELECT 'setting', setrole::regrole, setdatabase = 0, setconfig FROM pg_db_role_setting ORDER BY setrole::regrole::text, 3;
SELECT 'table', relname, relowner::regrole, relacl FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 2;
`;

ifPostgres('a dump and its database on a real PostgreSQL', () => {
  const clean = () => {
    const names = sql(
      "SELECT datname FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres'",
    )
      .split('\n')
      .filter(Boolean);
    for (const name of names) {
      sql(`DROP DATABASE "${name.replaceAll('"', '""')}" WITH (FORCE)`);
    }
    for (const role of ROLES) sql(`DROP ROLE IF EXISTS ${role}`);
    inside(['sh', '-c', 'rm -rf /tmp/store; mkdir /tmp/store']);
  };

  beforeAll(() => {
    inside(['sh', '-c', 'cat > /tmp/rclone; chmod 755 /tmp/rclone'], RCLONE);
  });
  beforeEach(clean);
  afterAll(clean);

  const application = (database = 'zitadel') => {
    const name = `"${database.replaceAll('"', '""')}"`;
    sql(`
      CREATE ROLE app_user LOGIN PASSWORD 'app-pw';
      CREATE ROLE org NOLOGIN;
      CREATE ROLE team NOLOGIN;
      CREATE ROLE reader LOGIN PASSWORD 'pw';
      CREATE ROLE auditor LOGIN PASSWORD 'pw' NOINHERIT;
      CREATE ROLE stranger LOGIN PASSWORD 'pw';
      GRANT org TO team;
      GRANT team TO reader;
      GRANT team TO auditor WITH ADMIN OPTION;
      GRANT pg_read_all_stats TO reader;
      CREATE DATABASE ${name} OWNER app_user;`);
    sql(
      `REVOKE ALL ON DATABASE ${name} FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${name} TO team;
      ALTER DATABASE ${name} SET search_path = "$user", public, extra;
      ALTER DATABASE ${name} SET app.tenant = 'it''s one';
      ALTER ROLE reader IN DATABASE ${name} SET search_path = '';
      ALTER ROLE app_user SET statement_timeout = '30s';
      CREATE TABLE public.events (id int);
      INSERT INTO public.events VALUES (1), (2);
      ALTER TABLE public.events OWNER TO app_user;
      GRANT SELECT ON public.events TO team;`,
      database,
    );
  };

  it('brings back roles, passwords, groups, access and settings on a server that never had them', () => {
    application();
    const before = sql(STATE, 'zitadel');
    expect(before).toContain('stranger');

    const dumped = dump();
    expect(dumped.stderr).toBe('');
    expect(dumped.status).toBe(0);
    expect(stored('database.sql')).not.toContain('stranger');
    sql('DROP DATABASE zitadel WITH (FORCE)');
    for (const role of ROLES) sql(`DROP ROLE ${role}`);

    const loaded = load();
    expect(loaded.stderr).toBe('');
    expect(loaded.status).toBe(0);
    const after = sql(STATE, 'zitadel');
    expect(after.split('\n')).toEqual(
      before.split('\n').filter((l) => !l.includes('stranger')),
    );
    expect(sql('SELECT count(*) FROM public.events', 'zitadel', 'reader')).toBe(
      '2',
    );
  });

  it('keeps out who was kept out, and loads twice', () => {
    application();
    expect(dump().status).toBe(0);
    sql('DROP DATABASE zitadel WITH (FORCE)');
    expect(load().status).toBe(0);
    expect(load().status).toBe(0);
    expect(() => sql('SELECT 1', 'zitadel', 'stranger')).toThrow(
      /permission denied for database/,
    );
    expect(sql('SELECT count(*) FROM public.events', 'zitadel')).toBe('2');
  });

  it('runs no program that is written beside the dump', () => {
    application();
    expect(dump().status).toBe(0);
    sql('DROP DATABASE zitadel WITH (FORCE)');
    const run = String.raw`\\! touch /tmp/store/ran-here`;
    inside([
      'sed',
      '-i',
      '-e',
      String.raw`2s|^|${run}\n|`,
      '-e',
      String.raw`$s|$|\n${run}|`,
      '/tmp/store/database.sql',
    ]);
    expect(stored('database.sql')).toContain(String.raw`\! touch`);
    const loaded = load();
    expect(loaded.status).not.toBe(0);
    expect(loaded.stderr).toMatch(/invalid input syntax for type json/);
    expect(inside(['ls', '/tmp/store/ran-here']).status).not.toBe(0);
  });

  it('leaves the password of a role that is already there', () => {
    application();
    expect(dump().status).toBe(0);
    sql("ALTER ROLE reader PASSWORD 'pw2'");
    const now = sql(
      "SELECT rolpassword FROM pg_authid WHERE rolname = 'reader'",
    );
    expect(load().status).toBe(0);
    expect(
      sql("SELECT rolpassword FROM pg_authid WHERE rolname = 'reader'"),
    ).toBe(now);
  });

  it('loads into a database whose own settings make it read-only', () => {
    application();
    sql('ALTER DATABASE zitadel SET default_transaction_read_only = on');
    expect(dump().status).toBe(0);
    sql('DROP DATABASE zitadel WITH (FORCE)');
    // The second time it is there already, and may be the one it signs in to.
    for (const declared of ['postgres', 'zitadel']) {
      const loaded = load(declared);
      expect(loaded.stderr).toBe('');
      expect(loaded.status).toBe(0);
    }
  });

  it.each([
    'host=203.0.113.9 user=evil',
    'postgresql://203.0.113.9/x',
    String.raw`it's \ "odd"`,
  ])('takes %s for a name, never for where to connect', (name) => {
    application(name);
    const dumped = dump();
    expect(dumped.stderr).toBe('');
    expect(dumped.stdout).toContain(`FLUI_DUMP_DATABASE=${name}`);
    sql(`DROP DATABASE "${name.replaceAll('"', '""')}" WITH (FORCE)`);
    const loaded = load();
    expect(loaded.stderr).toBe('');
    expect(loaded.stdout).toContain('FLUI_LOAD_TABLES=1');
  });

  it('does not count the tables an extension brought along', () => {
    sql(`CREATE DATABASE only_extension`);
    sql(
      'CREATE TABLE ext_owned (id int); CREATE EXTENSION pg_trgm; ALTER EXTENSION pg_trgm ADD TABLE ext_owned',
      'only_extension',
    );
    application();
    const dumped = dump();
    expect(dumped.status).toBe(0);
    expect(dumped.stdout).toContain('FLUI_DUMP_DATABASE=zitadel');
    expect(dumped.stdout).not.toContain('LEFT_OUT');
  });
});
