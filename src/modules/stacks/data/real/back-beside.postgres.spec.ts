jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { notLoaded } from '../../../backups/services/logical-dump-postgres.util';
import {
  killedOnce,
  restored,
  twice,
  untilAsked,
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

/** An ordinary restore, on the servers of `copied-roles.postgres.spec`: what it leaves when it is stopped, and what it leaves alone. */
const { FLUI_TEST_POSTGRES_FROM: FROM, FLUI_TEST_POSTGRES_TO: TO } =
  process.env;
const ifServers = FROM && TO ? describe : describe.skip;

const APP = `CREATE ROLE app LOGIN PASSWORD 'pw'; CREATE SCHEMA app AUTHORIZATION app;`;
const KEYS = `CREATE TABLE app.k (id int PRIMARY KEY); INSERT INTO app.k VALUES (1); CREATE TABLE app.l (id int REFERENCES app.k); INSERT INTO app.l VALUES (1);`;
/** Long enough for what happens beside it, in the rows and in an index. */
const SLOW = `CREATE FUNCTION app.slow(int) RETURNS bool LANGUAGE plpgsql IMMUTABLE AS $x$ BEGIN PERFORM pg_sleep(0.04); RETURN true; END $x$;
CREATE TABLE app.b_slow (id int); INSERT INTO app.b_slow SELECT generate_series(1, 60); ALTER TABLE app.b_slow ADD CHECK (app.slow(id));
CREATE INDEX i_slow ON app.b_slow (app.slow(id));`;
/** What another application, or a person, has in the same database. */
const OWN = `CREATE SCHEMA own; CREATE DOMAIN own.d AS int CONSTRAINT fits CHECK (VALUE > 0); CREATE TABLE own.t (id own.d PRIMARY KEY); INSERT INTO own.t VALUES (1), (2); SELECT lo_from_bytea(77, 'own');`;

ifServers('a PostgreSQL back from its backup, beside what is there', () => {
  jest.setTimeout(180_000);
  let from: Server;
  let to: Server;
  beforeEach(() => {
    const names = { user: 'shop', database: 'shop' };
    from = startServer({ container: FROM, port: 6101, ...names });
    to = startServer({ container: TO, port: 6102, ...names });
  });
  afterEach(() => {
    stopServer(from);
    stopServer(to);
  });
  const load = (started?: string, at = to) => {
    const ran = restored({ from, to: at, declared: 'shop', started });
    return { ...ran, all: ran.stdout + ran.stderr };
  };
  /** Nothing a load needs for itself is there any more. */
  const ofLoads = () =>
    sql(
      to,
      `SELECT (SELECT count(*) FROM pg_roles WHERE rolname LIKE 'flui%') + (SELECT count(*) FROM pg_database WHERE datname LIKE 'flui%')`,
      'postgres',
    );
  const done = (at = to) => {
    const ran = load(undefined, at);
    expect(ran.all).toContain('FLUI_LOAD_DONE');
    expect(ran.status).toBe(0);
    expect(ofLoads()).toBe('0');
    return ran.all;
  };
  /** Up again, when it is one that was started again. */
  const isUp = () =>
    beside(
      `for _ in $(seq 100); do pg_isready -q -h 127.0.0.1 -p ${to.port} && exit; sleep 0.2; done; exit 1`,
    );
  const app = (more: string, on = 'shop') => {
    sql(from, APP, on);
    sql(from, more, on, 'app');
  };
  const rows = (at: Server) => lookAt(at).rows;
  const holds = () =>
    sql(to, `SELECT count(*) FROM pg_class WHERE oid >= 16384`);
  const owners = () =>
    sql(
      to,
      `SELECT string_agg(DISTINCT tableowner, ',') FROM pg_tables WHERE schemaname = 'app'`,
    );
  const beside = (script: string) =>
    expect(inside(to.container, ['bash', '-c', script]).status).toBe(0);
  const at = () => `/tmp/flui-pg-${to.port}`;
  /** Starts the server again, as when its node goes, once that happens. */
  const restartOnce = (happens: string) =>
    beside(
      `(${happens}; pg_ctl -D ${at()} -m immediate -w restart -l ${at()}.log) > /dev/null 2>&1 &`,
    );
  const asks = (text: string, on = 'postgres') =>
    `PGPASSWORD=pw psql -h 127.0.0.1 -p ${to.port} -U shop -d ${on} -X -q -tA -c "${text}"`;
  /** Keeps the two from trading places for a while. */
  const inTheWay = () =>
    beside(
      `(${untilRowsOf('app.b_slow', to)}; ${asks(`BEGIN; COMMENT ON DATABASE shop IS 'x'; SELECT pg_sleep(12)`)}) > /dev/null 2>&1 &`,
    );

  const PREDATA = () => untilAsked('CREATE TABLE app.m', to);
  describe.each([
    ['what holds the rows', PREDATA, false, false],
    ['the rows', () => untilRowsOf('app.b_slow', to), false, false],
    ['an index', () => untilAsked('CREATE INDEX i_slow', to), false, false],
    ['trading places', () => untilAsked('ALTER DATABASE', to), true, false],
    [
      'what comes after',
      () =>
        `for _ in $(seq 1 900); do [ -z "$(${asks('SELECT 1 FROM app.k', 'shop')} 2> /dev/null)" ] || break; sleep 0.02; done`,
      false,
      true,
    ],
  ] as [string, () => string, boolean, boolean][])(
    'stopped during %s',
    (_, when, isHeld, isThere) => {
      it.each(['the job', 'the server'])('with %s', (what) => {
        // One long enough to be seen while it is made.
        app(
          `${KEYS}${SLOW}${Array.from({ length: when === PREDATA ? 1500 : 9 }, (_, i) => `CREATE TABLE app.m${i} (id int);`).join('')}`,
        );
        const before = lookAt(from);
        if (isHeld) inTheWay();
        if (what === 'the server') restartOnce(when());
        const ran = load(what === 'the job' ? killedOnce(when()) : undefined);
        if (!isThere) expect(ran.all).not.toContain('FLUI_LOAD_DONE');
        isUp();
        // As it was, or all of it.
        if (isThere) expect(lookAt(to)).toEqual(before);
        else expect(holds()).toBe('0');
        const said = done();
        expect(rows(to)).toEqual(before.rows);
        if (isThere) expect(said).toContain('FLUI_LOAD_ROLES=held');
        else expect(lookAt(to)).toEqual(before);
      });
    },
  );

  it.each(['the job', 'the server'])(
    'leaves what was there when it is stopped over it, with %s',
    (what) => {
      app(KEYS + SLOW);
      done();
      sql(to, `INSERT INTO app.k VALUES (2); ${OWN}`);
      sql(to, 'REVOKE CONNECT ON DATABASE shop FROM PUBLIC');
      const before = lookAt(to);
      sql(from, 'INSERT INTO app.k VALUES (3)');
      const when = untilRowsOf('app.b_slow', to);
      if (what === 'the server') restartOnce(when);
      const ran = load(what === 'the job' ? killedOnce(when) : undefined);
      expect(ran.all).not.toContain('FLUI_LOAD_DONE');
      isUp();
      expect(lookAt(to)).toEqual(before);
    },
  );

  it('leaves what is not of the backup, and who may connect, and says who no longer owns what', () => {
    app(KEYS);
    sql(to, OWN);
    sql(to, 'REVOKE CONNECT ON DATABASE shop FROM PUBLIC');
    const access = `SELECT datacl::text FROM pg_database WHERE datname = 'shop'`;
    const before = sql(to, access);
    for (const _ of [1, 2]) {
      const said = done();
      expect(said).toContain('FLUI_LOAD_ROLES=held');
      expect(notLoaded(said)).toMatch(
        /were not brought back, because the database already held something: .* with whose rights its rows and checks went in\.$/,
      );
      expect(sql(to, access)).toBe(before);
      expect(owners()).toBe('shop');
      expect(
        sql(
          to,
          `SELECT string_agg(id::text, ','), convert_from(lo_get(77), 'UTF8') FROM own.t`,
        ),
      ).toBe('1,2|own');
      expect(rows(to).filter((r) => !r.startsWith('own'))).toEqual(rows(from));
    }
  });

  it('leaves what was written after one that was stopped', () => {
    app(KEYS + SLOW);
    load(killedOnce(untilRowsOf('app.b_slow', to)));
    sql(to, 'CREATE TABLE since (id int); INSERT INTO since VALUES (5)');
    done();
    expect(sql(to, 'SELECT id FROM since')).toBe('5');
    expect(sql(to, 'SELECT count(*) FROM app.b_slow')).toBe('60');
  });

  it('leaves what is written while it goes on, to the last moment', () => {
    app(KEYS + SLOW);
    inTheWay();
    beside(
      `(${untilAsked('ALTER DATABASE', to)}; ${asks('CREATE TABLE since AS SELECT 5 AS id', 'shop')}) > /dev/null 2>&1 &`,
    );
    beside(
      `(${untilRowsOf('app.b_slow', to)}; ${asks('CREATE TABLE before AS SELECT 6 AS id', 'shop')}) > /dev/null 2>&1 &`,
    );
    expect(done()).toContain('FLUI_LOAD_ROLES=held');
    expect(sql(to, 'SELECT id FROM before')).toBe('6');
    expect(rows(to).filter((r) => r.startsWith('app'))).toEqual(rows(from));
  });

  it('comes in under a client that never stops connecting', () => {
    app(KEYS + SLOW);
    const before = lookAt(from);
    beside(
      `for _ in 1 2 3; do (for _ in $(seq 1 4000); do ${asks('SELECT pg_sleep(5)', 'shop')}; done) > /dev/null 2>&1 & done; echo`,
    );
    try {
      expect(done()).not.toMatch(/ROLES/);
      expect(lookAt(to)).toEqual(before);
    } finally {
      stopServer(to);
    }
  });

  it('keeps the settings, the access, the limit and what is said of the database it takes the place of', () => {
    app(KEYS);
    sql(
      to,
      `CREATE ROLE ops; ALTER DATABASE shop SET work_mem TO '7MB'; ALTER DATABASE shop CONNECTION LIMIT 33; COMMENT ON DATABASE shop IS 'it''s the shop';
REVOKE ALL ON DATABASE shop FROM PUBLIC; GRANT CONNECT ON DATABASE shop TO ops WITH GRANT OPTION; ALTER ROLE shop IN DATABASE shop SET work_mem TO '9MB'`,
    );
    const how = `SELECT pg_get_userbyid(datdba), datconnlimit, shobj_description(oid, 'pg_database'), (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(datacl) a), (SELECT string_agg(concat(setrole::regrole, setconfig), ',' ORDER BY setrole) FROM pg_db_role_setting WHERE setdatabase = d.oid) FROM pg_database d WHERE datname = 'shop'`;
    const before = sql(to, how);
    expect(before).toContain('33|it');
    expect(done()).not.toMatch(/ROLES|ACCESS/);
    expect(sql(to, how)).toBe(before);
    expect(owners()).toBe('app');
  });

  it('is not stopped by a schema somebody named after one of its own', () => {
    app(KEYS);
    sql(
      from,
      `CREATE SCHEMA flui_loading AUTHORIZATION app; COMMENT ON SCHEMA flui_loading IS 'flui: all that is here is of a load'`,
    );
    const before = lookAt(from);
    done();
    expect(lookAt(to)).toEqual(before);
    done();
    expect(rows(to)).toEqual(before.rows);
  });

  it('takes a grant that a load left behind along when it goes the other way', () => {
    sql(from, `${APP} CREATE DATABASE made OWNER app;`);
    sql(
      from,
      `CREATE FUNCTION fine(int) RETURNS bool LANGUAGE sql IMMUTABLE AS 'SELECT true'; CREATE TABLE needs (id int CHECK (fine(id))); INSERT INTO needs VALUES (1), (2);`,
      'made',
      'app',
    );
    sql(
      from,
      `ALTER FUNCTION fine(int) OWNER TO shop; REVOKE ALL ON FUNCTION fine(int) FROM PUBLIC, app;
CREATE ROLE flui_rows_0a_1 LOGIN PASSWORD 'pw'; COMMENT ON ROLE flui_rows_0a_1 IS 'flui: puts the rows in'; GRANT INSERT ON needs TO flui_rows_0a_1;`,
      'made',
    );
    const before = lookAt(from, 'made').rows;
    for (const why of ['lost', 'held']) {
      const said = done();
      expect(said).toContain(`FLUI_LOAD_ROWS=${why}`);
      expect(lookAt(to, 'made').rows).toEqual(before);
      expect(
        sql(
          to,
          `SELECT tableowner FROM pg_tables WHERE tablename = 'needs'`,
          'made',
        ),
      ).toBe('app');
    }
  });

  it('goes in as it always did for a user that is no superuser', () => {
    app(KEYS);
    sql(
      to,
      `CREATE ROLE small LOGIN PASSWORD 'pw'; ALTER DATABASE shop OWNER TO small`,
    );
    for (const _ of [1, 2]) {
      expect(done({ ...to, user: 'small' })).toContain('FLUI_LOAD_ROLES=user');
      expect(rows(to)).toEqual(rows(from));
      expect(owners()).toBe('small');
    }
  });

  it('goes in as it always did when there is no other database to tell from', () => {
    app(KEYS);
    sql(to, 'ALTER DATABASE template1 ALLOW_CONNECTIONS false', 'postgres');
    for (const _ of [1, 2]) {
      expect(done()).toContain('FLUI_LOAD_ROLES=alone');
      expect(rows(to)).toEqual(rows(from));
    }
  });

  it('names what ran with the rights of its user, as its owner could not', () => {
    sql(
      from,
      `${APP} CREATE TYPE app.e AS ENUM ('1'); CREATE FUNCTION app.cast_(app.e) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT 1'; CREATE CAST (app.e AS int) WITH FUNCTION app.cast_(app.e) AS IMPLICIT;
CREATE TABLE pk (id int PRIMARY KEY); INSERT INTO pk VALUES (1); CREATE TABLE app.fk (e app.e REFERENCES pk); INSERT INTO app.fk VALUES ('1'); ALTER TABLE app.fk OWNER TO app;
CREATE SCHEMA far; CREATE TABLE far.it (id int); INSERT INTO far.it VALUES (1); ALTER TABLE far.it OWNER TO app; ALTER TABLE far.it ADD CONSTRAINT pos CHECK (id > 0) NOT VALID;`,
    );
    const before = lookAt(from);
    const said = done();
    expect(said).not.toMatch(/ROLES|ROWS/);
    expect(notLoaded(said)).toMatch(
      /could not: far it pos app, app fk fk_e_fkey app\.$/,
    );
    expect(lookAt(to)).toEqual(before);
  });

  it('is right after another began while its roles were being made', () => {
    app(
      `CREATE TABLE app.t (id int); INSERT INTO app.t SELECT generate_series(1, 100)`,
    );
    sql(
      from,
      `DO $x$ BEGIN FOR i IN 1..12000 LOOP EXECUTE format('CREATE ROLE many_%s IN ROLE app', i); END LOOP; END $x$`,
    );
    const said = load(twice(untilAsked('CREATE ROLE many', to), 15)).all;
    expect(said).toMatch(/ended [1-9]\d* 0/);
    expect(said).not.toContain('ROLES=');
    expect(rows(to)).toEqual(rows(from));
    expect(owners()).toBe('app');
  });

  it('takes the settings as they are when it takes the place, and stays a template', () => {
    app(KEYS + SLOW);
    sql(from, `ALTER DATABASE shop SET statement_timeout TO '77s'`);
    sql(
      to,
      `ALTER DATABASE shop SET work_mem TO '7MB'; ALTER DATABASE shop SET lock_timeout TO '7s'; ALTER DATABASE shop SET statement_timeout TO '7s'; ALTER DATABASE shop IS_TEMPLATE true`,
    );
    const later = `ALTER DATABASE shop SET work_mem TO '11MB'; ALTER ROLE shop IN DATABASE shop SET work_mem TO '12MB'; ALTER DATABASE shop RESET lock_timeout; ALTER DATABASE shop CONNECTION LIMIT 44`;
    beside(
      `(${untilRowsOf('app.b_slow', to)}; ${later
        .split('; ')
        .map((one) => asks(one))
        .join('; ')}) > /dev/null 2>&1 &`,
    );
    expect(done()).not.toMatch(/ROLES|SETTINGS/);
    expect(owners()).toBe('app');
    expect(
      sql(
        to,
        `SELECT datistemplate, datconnlimit, (SELECT string_agg(e, ',' ORDER BY e) FROM pg_db_role_setting s, unnest(setconfig) e WHERE s.setdatabase = d.oid) FROM pg_database d WHERE datname = 'shop'`,
      ),
    ).toBe('t|44|statement_timeout=77s,work_mem=11MB,work_mem=12MB');
  });

  const SAID = `SELECT obj_description('public'::regnamespace), has_table_privilege('app', 'pg_authid', 'SELECT'), has_column_privilege('app', 'pg_authid', 'rolpassword', 'SELECT'), has_column_privilege('app', 'pg_subscription', 'subname', 'SELECT'), has_function_privilege('app', 'pg_sleep(float8)', 'EXECUTE'), has_language_privilege('app', 'sql', 'USAGE')`;
  it.each([
    `COMMENT ON SCHEMA public IS 'ours'`,
    'COMMENT ON SCHEMA public IS NULL',
    'GRANT SELECT ON pg_authid TO PUBLIC',
    'GRANT SELECT (rolpassword) ON pg_authid TO PUBLIC',
    'REVOKE SELECT (subname) ON pg_subscription FROM PUBLIC',
    'REVOKE EXECUTE ON FUNCTION pg_sleep(float8) FROM PUBLIC',
    'REVOKE USAGE ON LANGUAGE sql FROM PUBLIC',
  ])('leaves what the server itself brought as somebody made it: %s', (one) => {
    app(KEYS);
    sql(to, `CREATE ROLE app; ${one}`);
    const before = sql(to, SAID);
    expect(done()).toContain('FLUI_LOAD_ROLES=held');
    expect(sql(to, SAID)).toBe(before);
    expect(rows(to)).toEqual(rows(from));
  });

  const LEFT = (name: string, more = '') => {
    sql(to, `CREATE DATABASE ${name}`, 'postgres');
    sql(
      to,
      `COMMENT ON DATABASE ${name} IS 'flui: of a load that is not over'; ${more}`,
      name,
    );
  };
  it('takes away what every load before it left, one that listens to another server too', () => {
    app(KEYS);
    LEFT(
      'flui_load_00000000000a',
      `CREATE SUBSCRIPTION s CONNECTION 'host=127.0.0.1 port=1 dbname=x' PUBLICATION p WITH (connect = false, slot_name = 'theirs'); ALTER SUBSCRIPTION s ENABLE`,
    );
    LEFT('flui_load_00000000000b');
    expect(done()).not.toMatch(/ROLES|STUCK/);
    expect(owners()).toBe('app');
  });

  it('takes away its own when an older one stays there and it fails', () => {
    app(KEYS + SLOW);
    LEFT(
      'flui_load_00000000000a',
      'ALTER DATABASE flui_load_00000000000a IS_TEMPLATE true',
    );
    const when = untilRowsOf('app.b_slow', to);
    load(`(setsid sh /flui/main & P=$!; ${when}; kill -TERM -$P; wait $P)`);
    expect(
      sql(
        to,
        `SELECT string_agg(datname, ',') FROM pg_database WHERE datname LIKE 'flui%'`,
      ),
    ).toBe('flui_load_00000000000a');
  });

  it('leaves whoever reads what is made from now on with what it reads', () => {
    app(KEYS);
    sql(
      to,
      'CREATE ROLE reader; ALTER DEFAULT PRIVILEGES FOR ROLE shop GRANT SELECT ON TABLES TO reader',
    );
    for (const _ of [1, 2]) {
      expect(done()).toContain('FLUI_LOAD_ROLES=held');
      expect(
        sql(to, `SELECT has_table_privilege('reader', 'app.k', 'SELECT')`),
      ).toBe('t');
    }
  });

  it('names the one it could not take away, and takes the others', () => {
    app(KEYS);
    LEFT(
      'flui_load_00000000000a',
      'ALTER DATABASE flui_load_00000000000a IS_TEMPLATE true',
    );
    LEFT('flui_load_00000000000b');
    const { all, status } = load();
    expect(status).toBe(0);
    expect(all).toContain('FLUI_LOAD_STUCK=flui_load_00000000000a\n');
    expect(notLoaded(all)).toMatch(
      /could not be removed and still takes up room: flui_load_00000000000a\.$/,
    );
    expect(ofLoads()).toBe('1');
    expect(owners()).toBe('app');
  });

  it('goes in as it always did when somebody who is there cannot be made to leave', () => {
    app(KEYS + SLOW);
    beside(
      `(${asks('SELECT pg_sleep(900)', 'shop')}) > /dev/null 2>&1 & until PID=$(${asks(`SELECT pid FROM pg_stat_activity WHERE query = 'SELECT pg_sleep(900)'`)}) && [ -n "$PID" ]; do sleep 0.1; done; kill -STOP "$PID"; (${untilAsked('DROP DATABASE', to)}; kill -CONT "$PID") > /dev/null 2>&1 &`,
    );
    const { all, status } = load('timeout 100 sh /flui/main');
    expect(all).toContain('FLUI_LOAD_ROLES=place');
    expect(notLoaded(all)).toContain('could not take its place');
    expect(status).toBe(0);
    expect(ofLoads()).toBe('0');
    expect(rows(to)).toEqual(rows(from));
  });

  describe('into a database the application made', () => {
    const READS = `SELECT has_table_privilege('reader', 'app.quiet', 'SELECT, INSERT'), has_function_privilege('reader', 'app.told()', 'EXECUTE')`;
    const GIVEN = `SELECT string_agg(concat_ws(' ', defaclrole::regrole, defaclnamespace::regnamespace, defaclobjtype, (SELECT array_agg(a::text ORDER BY a::text) FROM unnest(defaclacl) a)), E'\\n' ORDER BY defaclnamespace, defaclobjtype) FROM pg_default_acl`;
    /** Of what is made from now on, and of nothing that is there. */
    const FROM_NOW_ON = `ALTER DEFAULT PRIVILEGES FOR ROLE shop GRANT SELECT ON TABLES TO reader; ALTER DEFAULT PRIVILEGES FOR ROLE shop REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;`;
    const made = () => {
      sql(from, `${APP} CREATE ROLE reader; CREATE DATABASE made OWNER app`);
      sql(from, 'CREATE SCHEMA app AUTHORIZATION app', 'made');
      sql(
        from,
        `CREATE TABLE app.quiet (id int); INSERT INTO app.quiet VALUES (1); CREATE FUNCTION app.told() RETURNS int LANGUAGE sql AS 'SELECT 1'; ${SLOW}`,
        'made',
        'app',
      );
      sql(from, FROM_NOW_ON, 'made');
      done();
      expect(sql(to, READS, 'made')).toBe('f|t');
    };

    it('gives nobody more than they had when it goes in over itself', () => {
      made();
      const given = sql(to, GIVEN, 'made');
      expect(given).toContain('reader=r/shop');
      // Neither lost nor given on what is brought back: one of after the backup.
      sql(
        to,
        'ALTER DEFAULT PRIVILEGES FOR ROLE shop IN SCHEMA app GRANT INSERT ON TABLES TO reader WITH GRANT OPTION',
        'made',
      );
      const all = sql(to, GIVEN, 'made');
      for (const _ of [1, 2]) {
        expect(done()).toContain('FLUI_LOAD_ROWS=held');
        expect(sql(to, READS, 'made')).toBe('f|t');
        expect(sql(to, GIVEN, 'made')).toBe(all);
      }
    });

    it.each([
      'something in the way',
      'the job ended',
      'the server started again',
    ])(
      'leaves what is given from now on as it was after one that failed, with %s',
      (what) => {
        made();
        // Whoever fails later than that finds it asked for already.
        if (what === 'something in the way') {
          sql(to, 'CREATE VIEW on_it AS SELECT * FROM app.quiet', 'made');
        }
        const given = sql(to, GIVEN, 'made');
        const before = lookAt(to, 'made');
        const when = untilRowsOf('app.b_slow', to);
        if (what === 'the server started again') restartOnce(when);
        const ran = load(
          what === 'the job ended'
            ? `(setsid sh /flui/main & P=$!; ${when}; kill -TERM -$P; wait $P)`
            : undefined,
        );
        expect(ran.all).not.toContain('FLUI_LOAD_DONE');
        isUp();
        expect(sql(to, GIVEN, 'made')).toBe(given);
        expect(lookAt(to, 'made')).toEqual(before);
      },
    );
  });

  it('is not in a backup, nor one of the databases there are', () => {
    app(KEYS);
    sql(from, 'CREATE DATABASE flui_load_0123456789ab', 'postgres');
    sql(
      from,
      `COMMENT ON DATABASE flui_load_0123456789ab IS 'flui: of a load that is not over'`,
      'postgres',
    );
    sql(from, 'CREATE TABLE half (id int)', 'flui_load_0123456789ab');
    const { dumped } = restored({ from, to, declared: 'shop' });
    expect(dumped).toContain('FLUI_DUMP_DATABASE=shop');
    expect(dumped).not.toContain('LEFT_OUT');
  });
});
