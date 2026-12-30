jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import {
  AROUND_ROWS,
  HIDES,
  IN_ROWS,
  SECRETS,
  STEALS,
} from '../../testing/evil-rows';
import {
  WAYS,
  killedOnce,
  restored,
  step,
  twice,
  untilRowsOf,
} from '../../testing/postgres-copies';
import {
  Server,
  inside,
  lookAt,
  sql,
  startServer,
  stopServer,
} from '../../testing/postgres-servers';
import { familyOf, runFiles } from '../step-scripts.core';
import { CopyJob, whyNotCopied } from './copy-scripts.core';
import { settingsFiles } from './later-settings.core';

/** Whose rights a row goes in with, on the servers of `copied-roles.postgres.spec`. */
const { FLUI_TEST_POSTGRES_FROM: FROM, FLUI_TEST_POSTGRES_TO: TO } =
  process.env;
const ifServers = FROM && TO ? describe : describe.skip;

const APP = `CREATE ROLE app LOGIN PASSWORD 'pw'; CREATE SCHEMA app AUTHORIZATION app;`;
const evils = (at: Server) =>
  sql(
    at,
    `SELECT coalesce(string_agg(rolname, ' ' ORDER BY 1), '-') FROM pg_roles WHERE rolname LIKE 'evil%'`,
    'postgres',
  );
/** Nothing a load needs for itself is there any more. */
const ofLoads = (at: Server) =>
  sql(
    at,
    `SELECT (SELECT count(*) FROM pg_roles WHERE rolname LIKE 'flui%') + (SELECT count(*) FROM pg_database WHERE datname LIKE 'flui%')`,
    'postgres',
  );
const DOMAINS = `SELECT contypid::regtype, conname, convalidated, pg_get_constraintdef(oid), obj_description(oid, 'pg_constraint') FROM pg_constraint WHERE contypid <> 0 AND contype = 'c' ORDER BY contypid::regtype::text, 2`;
const names = { user: 'shop', database: 'shop' };

ifServers.each([...Object.keys(WAYS), 'back into its own'])(
  'rows that go in as their owners, %s',
  (way) => {
    jest.setTimeout(180_000);
    const isBack = way === 'back into its own';
    let from: Server;
    let to: Server;
    const start = (b: Partial<Server> = {}) => {
      from = startServer({ container: FROM, port: 6101, ...names });
      to = startServer({ container: TO, port: 6102, ...names, ...b });
    };
    afterEach(() => {
      stopServer(from);
      stopServer(to);
    });
    const load = (started?: string) => {
      const job: CopyJob = {
        id: 'c0py',
        into: { ...to, host: '127.0.0.1', password: 'pw' },
        mostBytes: 2e9,
      };
      const asked = { from, to, declared: 'shop', job, started };
      const ran = isBack ? restored(asked) : WAYS[way](asked);
      return { ...ran, all: ran.stdout + ran.stderr };
    };
    const DONE = isBack ? 'FLUI_LOAD_DONE' : 'FLUI_COPY_DONE=yes';
    const done = (started?: string) => {
      const ran = load(started);
      expect(ran.all).toContain(DONE);
      expect(ran.status).toBe(0);
      if (!isBack) {
        expect(step(to, settingsFiles(familyOf('postgres'))).stderr).toBe('');
      }
      expect(ofLoads(to)).toBe('0');
      return ran.all;
    };
    const failed = (started?: string) => {
      const ran = load(started);
      expect(ran.all).not.toContain(DONE);
      expect(ofLoads(to)).toBe('0');
      return ran.all;
    };
    const rows = (at: Server) => lookAt(at).rows;

    it('runs nothing of a plain user as anybody else', () => {
      start();
      sql(from, APP);
      sql(from, IN_ROWS + AROUND_ROWS, 'shop', 'app');
      const before = lookAt(from);
      const domains = sql(from, DOMAINS);
      expect(evils(from)).toBe('-');
      expect(done()).not.toMatch(/ROLES|VIEWS|RAN/);
      expect(evils(to)).toBe('-');
      expect(lookAt(to)).toEqual(before);
      expect(sql(to, DOMAINS)).toBe(domains);
    });

    it('lends nobody a table to compute a view with', () => {
      start();
      sql(from, APP + SECRETS);
      sql(from, STEALS, 'shop', 'app');
      sql(from, HIDES);
      const said = done();
      expect(sql(to, 'SELECT count(*) FROM app.stolen')).toBe('0');
      expect(said).toContain('_VIEWS=app.over_it, app.seen, app.twice\n');
      sql(to, 'GRANT SELECT ON public.secrets TO app');
      sql(to, 'REFRESH MATERIALIZED VIEW app.seen');
      expect(sql(to, 'SELECT word FROM app.seen')).toBe('hidden');
    });

    it('takes sequences, large objects, forced policies and whoever took its own rights away as they are', () => {
      start();
      sql(
        from,
        `${APP} CREATE SEQUENCE app.n; SELECT setval('app.n', 77); ALTER SEQUENCE app.n OWNER TO app;
SELECT lo_from_bytea(4242, '\\x00ff10'); ALTER LARGE OBJECT 4242 OWNER TO app;
CREATE TABLE app.forced (id int CHECK (id > 0)); INSERT INTO app.forced VALUES (1), (2); ALTER TABLE app.forced OWNER TO app;
ALTER TABLE app.forced ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY; CREATE POLICY none ON app.forced USING (false);
CREATE TABLE app.closed (id int CHECK (id > 0)); INSERT INTO app.closed VALUES (1), (2); ALTER TABLE app.closed OWNER TO app;
SET ROLE app; REVOKE INSERT, UPDATE ON app.closed FROM app; RESET ROLE;
CREATE SCHEMA far; CREATE TABLE far.bare (id int, v text); INSERT INTO far.bare VALUES (1, 'x'); ALTER TABLE far.bare OWNER TO app;`,
      );
      const before = lookAt(from);
      const more = `SELECT last_value, is_called, lo_get(4242) FROM app.n`;
      expect(done()).not.toMatch(/ROLES/);
      expect(lookAt(to)).toEqual(before);
      expect(sql(to, more)).toBe('77|t|\\x00ff10');
    });

    const lacking = (more: string, said = 'FLUI_LOAD_ROLES=lost') => {
      start();
      sql(from, APP);
      sql(
        from,
        `CREATE FUNCTION app.fine(int) RETURNS bool LANGUAGE sql IMMUTABLE AS 'SELECT true';
CREATE TABLE app.a_first (id int); INSERT INTO app.a_first SELECT generate_series(1, 5000);
CREATE TABLE app.needs (id int); INSERT INTO app.needs VALUES (1), (2);
CREATE TABLE app.z_last (id int PRIMARY KEY); INSERT INTO app.z_last VALUES (7);`,
        'shop',
        'app',
      );
      sql(from, more);
      const before = rows(from);
      if (!isBack) return whyNotCopied(failed(), 'x');
      // All of it is there, of the only one it can belong to, and once.
      for (const why of [said, 'FLUI_LOAD_ROLES=held']) {
        expect(done()).toContain(why);
        // Whoever could connect still can.
        expect(
          sql(
            to,
            `SELECT count(*) FROM pg_database, aclexplode(coalesce(datacl, acldefault('d', datdba))) a WHERE datname = 'shop' AND a.grantee = 0 AND a.privilege_type = 'CONNECT'`,
          ),
        ).toBe('1');
        expect(rows(to)).toEqual(before);
        expect(
          sql(
            to,
            `SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname IN ('app', 'far')`,
          ),
        ).toBe(why.includes('ROLES') ? 'shop' : 'app');
      }
      return null;
    };

    it('stops in the middle of the rows when an owner may not use what its table needs', () => {
      const why = lacking(
        `ALTER TABLE app.needs ADD CHECK (app.fine(id)); ALTER FUNCTION app.fine(int) OWNER TO shop; REVOKE ALL ON FUNCTION app.fine(int) FROM PUBLIC, app;`,
      );
      expect(why).toEqual(isBack ? null : expect.stringContaining('"app"'));
    });

    it('stops after the rows when an owner may not use what its index needs', () => {
      const why = lacking(
        `CREATE INDEX ON app.needs (app.fine(id)); ALTER FUNCTION app.fine(int) OWNER TO shop; REVOKE ALL ON FUNCTION app.fine(int) FROM PUBLIC, app;`,
      );
      expect(why).toEqual(isBack ? null : 'x');
    });

    it('stops before the rows when an owner may not even name its table, which runs code', () => {
      const why = lacking(
        `CREATE SCHEMA far; CREATE TABLE far.it (id int CHECK (id > 0)); INSERT INTO far.it VALUES (1); ALTER TABLE far.it OWNER TO app;`,
        'FLUI_LOAD_RAN=far it app\n',
      );
      expect(why).toEqual(
        isBack ? null : expect.stringContaining('far it app'),
      );
    });

    /** Long enough for what happens beside it. */
    const SLOW = `CREATE FUNCTION app.slow(int) RETURNS bool LANGUAGE plpgsql IMMUTABLE AS $x$ BEGIN PERFORM pg_sleep(0.04); RETURN true; END $x$;
CREATE TABLE app.a_first (id int); INSERT INTO app.a_first SELECT generate_series(1, 5000);
CREATE TABLE app.b_slow (id int); INSERT INTO app.b_slow SELECT generate_series(1, 100); ALTER TABLE app.b_slow ADD CHECK (app.slow(id));
CREATE TABLE app.c_last (id int);`;

    it('is loaded again from the start after one that was killed', () => {
      start();
      sql(from, APP);
      sql(from, SLOW, 'shop', 'app');
      load(killedOnce(untilRowsOf('app.b_slow', to)));
      expect(ofLoads(to)).not.toBe('0');
      // Nor is what it left of one backup in the way of another.
      sql(from, 'DROP TABLE app.a_first');
      const before = lookAt(from);
      done();
      expect(lookAt(to)).toEqual(before);
    });

    it.each([0, 1, 4])('is right after two at once, %d s apart', (apart) => {
      start();
      sql(from, APP);
      sql(from, SLOW, 'shop', 'app');
      const before = lookAt(from);
      const said = load(twice(apart)).all;
      // Whoever says it is done left all of it there.
      expect(said).toMatch(/ended \d+ \d+/);
      if (/ended (0 \d+|\d+ 0)/.test(said)) {
        expect(lookAt(to).rows).toEqual(before.rows);
      }
      const after = done();
      if (after.includes('ROLES=held')) {
        expect(rows(to)).toEqual(before.rows);
      } else expect(lookAt(to)).toEqual(before);
    });

    it('is not of a load what one that was killed left in a backup of it', () => {
      start();
      sql(
        from,
        `${APP} CREATE TABLE app.t (id int); INSERT INTO app.t VALUES (1); ALTER TABLE app.t OWNER TO app;
CREATE ROLE flui_rows_0a_1 LOGIN PASSWORD 'pw'; COMMENT ON ROLE flui_rows_0a_1 IS 'flui: puts the rows in'; GRANT app TO flui_rows_0a_1; GRANT CONNECT ON DATABASE shop TO flui_rows_0a_1; GRANT INSERT ON app.t TO flui_rows_0a_1;`,
      );
      const before = rows(from);
      expect(done()).not.toMatch(/ROLES|ACCESS/);
      expect(rows(to)).toEqual(before);
      expect(
        sql(to, `SELECT relacl::text FROM pg_class WHERE relname = 't'`),
      ).not.toContain('flui');
    });

    if (!isBack) {
      it('is loaded again after one that was killed with no database left', () => {
        start();
        sql(from, APP);
        sql(from, IN_ROWS, 'shop', 'app');
        const before = lookAt(from);
        sql(to, 'CREATE DATABASE flui_empty', 'postgres');
        sql(to, 'DROP DATABASE shop', 'postgres');
        done();
        expect(lookAt(to)).toEqual(before);
      });
    }

    it('goes on beside a client that is connected, and its access is of no use to anybody else', () => {
      start(isBack ? {} : { user: 'ad min' });
      sql(from, APP);
      sql(
        from,
        `${SLOW} CREATE TABLE app.who (id int, s text DEFAULT 'x'); INSERT INTO app.who VALUES (1);`,
        'shop',
        'app',
      );
      sql(from, 'CREATE TABLE z_last AS SELECT 1 AS id');
      const before = rows(from);
      sql(to, `ALTER SYSTEM SET idle_session_timeout = '1s'`);
      sql(to, `CREATE ROLE seer SUPERUSER LOGIN PASSWORD 'pw'`);
      sql(to, `ALTER SYSTEM SET log_statement = 'all'`);
      sql(to, 'SELECT pg_reload_conf()');
      const ask = `psql -h 127.0.0.1 -p ${to.port} -U seer -X -tA -d`;
      const seen = `/tmp/flui-pg-${to.port}.seen`;
      const beside = `rm -f ${seen}*; export PGPASSWORD=pw
(${ask} shop -c 'SELECT pg_sleep(60)' > /dev/null 2>&1 &)
( for i in $(seq 1 200); do ${ask} postgres -c "SELECT rolname, rolvaliduntil < now() + interval '6 minutes', rolconnlimit, rolsuper, (SELECT string_agg(roleid::regrole::text, ',') FROM pg_auth_members WHERE member = r.oid) FROM pg_roles r WHERE rolname LIKE 'flui_rows%'" >> ${seen}.roles 2> /dev/null; sleep 0.1; done ) > /dev/null 2>&1 &`;
      expect(inside(to.container, ['bash', '-c', beside]).status).toBe(0);
      const runs = way === 'from the original' ? from : to;
      const watch = `rm -f ${seen}.args; ( for i in $(seq 1 200); do ps -o args >> ${seen}.args; sleep 0.1; done ) > /dev/null 2>&1 &`;
      expect(inside(runs.container, ['bash', '-c', watch]).status).toBe(0);
      expect(done()).not.toContain('ROLES=lost');
      expect(rows(to)).toEqual(before);
      const read = (path: string, at = to) =>
        inside(at.container, ['cat', path]).stdout ?? '';
      const roles = new Set(
        read(`${seen}.roles`)
          .split('\n')
          .filter(Boolean)
          .map((l) => l.replace(/^flui_rows_[0-9a-f]{12}_\d+/, 'it')),
      );
      expect([...roles].filter((l) => l.startsWith('it|'))).toEqual([
        'it|t|1|f|app',
      ]);
      const args = read(`${seen}.args`, runs);
      expect(args).toContain('pg_restore');
      expect(args).not.toMatch(/\b[0-9a-f]{48}\b/);
      const log = read(`/tmp/flui-pg-${to.port}.log`);
      expect(log).toContain('log_statement');
      expect(log).not.toMatch(/[0-9a-f]{48}/);
    });

    if (isBack) {
      it('keeps the owners of a database the application made when they cannot put the rows in', () => {
        start();
        sql(from, `${APP} CREATE DATABASE made OWNER app;`);
        sql(
          from,
          `CREATE FUNCTION fine(int) RETURNS bool LANGUAGE sql IMMUTABLE AS 'SELECT true'; CREATE TABLE needs (id int CHECK (fine(id))); INSERT INTO needs VALUES (1), (2);
CREATE MATERIALIZED VIEW seen AS SELECT id FROM needs;`,
          'made',
          'app',
        );
        sql(
          from,
          'ALTER FUNCTION fine(int) OWNER TO shop; REVOKE ALL ON FUNCTION fine(int) FROM PUBLIC, app;',
          'made',
        );
        const before = lookAt(from, 'made');
        for (const why of ['lost', 'held']) {
          const said = done();
          expect(said).toContain(`FLUI_LOAD_ROWS=${why}`);
          expect(said).not.toContain('ROLES=lost');
          expect(lookAt(to, 'made')).toEqual(before);
        }
      });

      it('does not go the other way when the server went away meanwhile', () => {
        start();
        sql(from, APP);
        sql(from, SLOW, 'shop', 'app');
        const before = rows(from);
        const at = `/tmp/flui-pg-${to.port}`;
        inside(to.container, [
          'bash',
          '-c',
          `(${untilRowsOf('app.b_slow', to)}; pg_ctl -D ${at} -m immediate -w restart -l ${at}.log > /dev/null 2>&1) > /dev/null 2>&1 &`,
        ]);
        const ran = load();
        expect(ran.all).not.toMatch(/FLUI_LOAD_(DONE|ROLES)/);
        expect(ran.status).not.toBe(0);
        done();
        expect(rows(to)).toEqual(before);
      });
      return;
    }

    it('knows its user by the name a policy has for it, when nobody else is there', () => {
      start({ user: 'ad min' });
      sql(
        from,
        `CREATE TABLE notes (id int); INSERT INTO notes VALUES (1); CREATE POLICY own ON notes TO shop USING (true);`,
      );
      done();
      expect(lookAt(to).policies).toEqual([
        'public|notes|own|PERMISSIVE|{"ad min"}|ALL|true|',
      ]);
    });

    it('takes a policy for a role that nothing else in the original is of or for', () => {
      start({ user: 'ad min' });
      sql(
        from,
        `CREATE ROLE "re-ader"; CREATE TABLE notes (id int); INSERT INTO notes VALUES (1);
ALTER TABLE notes ENABLE ROW LEVEL SECURITY; CREATE POLICY own ON notes TO "re-ader" USING (true);`,
      );
      done();
      expect(lookAt(to).policies).toEqual(lookAt(from).policies);
      expect(rows(to)).toEqual(rows(from));
    });

    it('sets what came with it only once a command of the application is over', () => {
      start();
      sql(
        from,
        `${APP} CREATE TABLE app.t (id int); ALTER TABLE app.t OWNER TO app; CREATE TEXT SEARCH CONFIGURATION app.mine (COPY = simple);
ALTER ROLE shop SET statement_timeout TO '100ms'; ALTER DATABASE shop SET default_transaction_read_only TO on;
ALTER ROLE app SET search_path TO "$user", app, "ada@acme.com"; ALTER ROLE app SET default_text_search_config TO 'app.mine';
ALTER ROLE shop SET default_text_search_config TO 'ada.lovelace'; ALTER DATABASE shop SET search_path TO "ada@acme.com";`,
        'shop',
      );
      const ran = load();
      expect(ran.stdout).toContain('FLUI_COPY_LATER=yes');
      expect(ran.stdout).toContain(
        'FLUI_COPY_SETTINGS=default_text_search_config, search_path\n',
      );
      expect(ran.stdout).not.toMatch(/ada|acme/);
      expect(lookAt(to).settings).toEqual([]);
      const command = step(
        to,
        runFiles(
          `PGPASSWORD=pw psql -h 127.0.0.1 -p ${to.port} -U shop -v ON_ERROR_STOP=1 -c "SELECT pg_sleep(0.3)" -c "INSERT INTO app.t VALUES (1)"`,
        ),
      );
      expect(command.status).toBe(0);
      const last = settingsFiles(familyOf('postgres'));
      for (const _ of [1, 2]) expect(step(to, last).status).toBe(0);
      expect(lookAt(to).settings.sort()).toEqual([
        '-|t|default_transaction_read_only=on',
        'app|f|default_text_search_config=app.mine',
        'app|f|search_path="$user", app',
        'shop|f|statement_timeout=100ms',
      ]);
      expect(ofLoads(to)).toBe('0');
    });
  },
);
