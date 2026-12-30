jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import {
  WAYS,
  fromBefore,
  restored,
  step,
} from '../../testing/postgres-copies';
import {
  Server,
  givesOldPasswords,
  lookAt,
  sql,
  startServer,
  stopServer,
} from '../../testing/postgres-servers';
import { familyOf, sqlFiles, verifyFiles } from '../step-scripts.core';
import { CopyJob, toldOfRoles, whyNotCopied } from './copy-scripts.core';
import { settingsFiles } from './later-settings.core';

/**
 * The real script between two real servers, for what a stand-in cannot prove:
 * that the copy has the same roles, owners, grants, policies and rows.
 *
 *   podman run -d --name flui-from --network none docker.io/library/postgres:15-alpine sleep infinity
 *   podman run -d --name flui-to --network container:flui-from docker.io/library/postgres:17-alpine sleep infinity
 *   FLUI_TEST_POSTGRES_FROM=flui-from FLUI_TEST_POSTGRES_TO=flui-to pnpm exec jest copied-roles.postgres
 */
const { FLUI_TEST_POSTGRES_FROM: FROM, FLUI_TEST_POSTGRES_TO: TO } =
  process.env;
const ifServers = FROM && TO ? describe : describe.skip;

/** What an application with roles of its own leaves behind. */
const ROLES = `
CREATE ROLE reader NOLOGIN;
CREATE ROLE app LOGIN PASSWORD 'app-pw';
CREATE ROLE "job runner" LOGIN PASSWORD 'job-pw' NOINHERIT;
CREATE ROLE ops LOGIN SUPERUSER PASSWORD 'ops-pw';
CREATE ROLE auditor NOLOGIN BYPASSRLS;
CREATE ROLE owner_of_all NOLOGIN CREATEDB;
CREATE ROLE team NOLOGIN;
CREATE ROLE unused LOGIN PASSWORD 'unused-pw';
CREATE ROLE for_a_while LOGIN PASSWORD 'w' VALID UNTIL '2031-02-03 04:05:06+00' CONNECTION LIMIT 3;
GRANT shop TO for_a_while;
GRANT team TO shop WITH ADMIN OPTION;
GRANT reader TO app WITH ADMIN OPTION;
GRANT team TO app, "job runner";
GRANT pg_read_all_stats TO ops;`;
const OBJECTS = `
CREATE TABLE public.plain (id int PRIMARY KEY, v text);
INSERT INTO public.plain SELECT i, md5(i::text) FROM generate_series(1, 500) i;
CREATE SCHEMA store AUTHORIZATION owner_of_all;
CREATE TABLE store.orders (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, who text, total int, secret text);
INSERT INTO store.orders (who, total, secret) SELECT CASE WHEN i % 3 = 0 THEN 'reader' ELSE 'app' END, i, 's' || i FROM generate_series(1, 300) i;
ALTER TABLE store.orders OWNER TO owner_of_all;
CREATE TABLE store.lines (order_id int REFERENCES store.orders, n int);
INSERT INTO store.lines SELECT i, i * 2 FROM generate_series(1, 300) i;
ALTER TABLE store.lines OWNER TO app;
ALTER TABLE store.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE store.lines ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY read_own ON store.orders FOR SELECT TO reader USING (who = current_user);
CREATE POLICY all_of_app ON store.orders TO app, "job runner" USING (true) WITH CHECK (total > 0);
CREATE POLICY of_its_user ON store.orders TO shop USING (total < 100);
CREATE POLICY everybody ON store.lines FOR SELECT USING (n > 10);
GRANT USAGE ON SCHEMA store TO app, reader, "job runner";
GRANT CREATE ON SCHEMA public TO app;
SET ROLE owner_of_all;
GRANT SELECT ON store.orders TO app WITH GRANT OPTION;
RESET ROLE;
SET ROLE app;
GRANT SELECT ON store.orders TO reader;
RESET ROLE;
GRANT UPDATE (total) ON store.orders TO "job runner";
GRANT INSERT ON public.plain TO PUBLIC;
CREATE VIEW store.seen AS SELECT id, who FROM store.orders;
ALTER VIEW store.seen OWNER TO auditor;
CREATE MATERIALIZED VIEW store.empty AS SELECT count(*) AS n FROM store.orders WITH NO DATA;
ALTER MATERIALIZED VIEW store.empty OWNER TO owner_of_all;
CREATE MATERIALIZED VIEW store.full AS SELECT who, sum(total) AS t FROM store.orders GROUP BY who;
ALTER MATERIALIZED VIEW store.full OWNER TO owner_of_all;
CREATE FUNCTION store.total() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS 'SELECT sum(total) FROM store.orders';
ALTER FUNCTION store.total() OWNER TO auditor;
REVOKE EXECUTE ON FUNCTION store.total() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION store.total() TO reader;
CREATE SEQUENCE store.numbers;
ALTER SEQUENCE store.numbers OWNER TO ops;
GRANT USAGE ON SEQUENCE store.numbers TO app;
ALTER DEFAULT PRIVILEGES FOR ROLE owner_of_all IN SCHEMA store GRANT SELECT ON TABLES TO reader;
ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO team;
ALTER DEFAULT PRIVILEGES FOR ROLE owner_of_all GRANT ALL ON SEQUENCES TO shop;
SELECT lo_create(4242);
ALTER LARGE OBJECT 4242 OWNER TO app;`;
const ACCESS = `
ALTER DATABASE shop OWNER TO owner_of_all;
REVOKE CONNECT ON DATABASE shop FROM PUBLIC;
GRANT CONNECT ON DATABASE shop TO app, reader;
ALTER ROLE app SET statement_timeout TO '7s';
ALTER ROLE app IN DATABASE shop SET search_path TO store, public;
ALTER DATABASE shop SET work_mem TO '5MB';`;

ifServers.each(Object.keys(WAYS))(
  'a PostgreSQL with roles of its own, %s',
  (way) => {
    const isLive = way === 'from the original';
    jest.setTimeout(120_000);
    let from: Server;
    let to: Server;
    const start = (a: Partial<Server> = {}, b: Partial<Server> = {}) => {
      const names = { user: 'shop', database: 'shop' };
      from = startServer({ container: FROM, port: 6101, ...names, ...a });
      to = startServer({ container: TO, port: 6102, ...names, ...b });
    };
    afterEach(() => {
      stopServer(from);
      stopServer(to);
    });

    const copied = (more: Partial<CopyJob> = {}, declared = from.database) => {
      const job: CopyJob = {
        id: 'c0py',
        into: { ...to, host: '127.0.0.1', password: 'pw' },
        mostBytes: 1e9,
        ...more,
      };
      const { status, stdout } = WAYS[way]({ from, to, declared, job });
      return { status, said: stdout };
    };
    /** Everything as in the original, but for the roles its database has nothing to do with. */
    const expectSame = (before: ReturnType<typeof lookAt>) => {
      expect(lookAt(from)).toEqual(before);
      expect(lookAt(to)).toEqual({
        ...before,
        roles: before.roles.filter((r) => !r.startsWith('unused|')),
      });
    };

    it('has the same roles, owners, grants, policies and rows, and no password', () => {
      start();
      sql(from, ROLES + OBJECTS + ACCESS);
      const before = lookAt(from);
      done(copied());
      expectSame(before);
      expect(
        sql(
          to,
          `SELECT count(*) FROM pg_authid WHERE rolpassword IS NOT NULL AND rolname <> 'shop'`,
        ),
      ).toBe('0');
    });

    const SMALL = `
CREATE TABLE notes (id int PRIMARY KEY, who text);
INSERT INTO notes SELECT i, 'w' || i FROM generate_series(1, 50) i;`;
    const READER = `
CREATE ROLE reader NOLOGIN;
GRANT SELECT ON notes TO reader;
ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY own ON notes FOR SELECT TO reader USING (who = 'w1');`;
    const done = (ran: ReturnType<typeof copied>) => {
      expect(ran.said).toContain('FLUI_COPY_DONE=yes');
      expect(ran.status).toBe(0);
      const last = step(to, settingsFiles(familyOf('postgres')));
      expect(last.stderr).toBe('');
      expect(last.status).toBe(0);
      return ran.said;
    };

    it('is as it always was when there is nobody else', () => {
      start();
      sql(from, SMALL);
      const before = lookAt(from);
      expect(done(copied())).not.toMatch(/NO_PASSWORD|ROLES/);
      expectSame(before);
    });

    it('goes into a database of another name, which stays the only one', () => {
      start({}, { user: 'ad min', database: `co'py "2` });
      sql(from, ROLES + OBJECTS + ACCESS);
      const before = lookAt(from);
      done(copied());
      expect(lookAt(from)).toEqual(before);
      expect(sorted(lookAt(to))).toEqual(sorted(asIn(before, 'ad min')));
      expect(sql(to, 'SELECT 1', to.database, 'ad min', 'pw')).toBe('1');
      expect(
        sql(to, 'SELECT datname FROM pg_database ORDER BY 1').split('\n'),
      ).toEqual([`co'py "2`, 'postgres', 'template0', 'template1']);
    });

    /** The same, under the name its user has in the copy; in whatever order the names come. */
    const asIn = (before: ReturnType<typeof lookAt>, user: string) => ({
      ...JSON.parse(JSON.stringify(before).replaceAll('shop', user)),
      roles: before.roles
        .filter((r) => !r.startsWith('unused|'))
        .map((r) => r.replace('shop', user)),
    });
    const sorted = (looked: Record<string, string[]>) =>
      Object.fromEntries(
        Object.entries(looked).map(([what, lines]) => [
          what,
          lines
            .map((l) =>
              l
                .split(/[|,{}" ]+/)
                .sort()
                .join(' '),
            )
            .sort(),
        ]),
      );

    it('is loaded also when the original starts everything read-only, and starts so too', () => {
      start();
      sql(
        from,
        `${SMALL}${READER}
ALTER ROLE shop SET default_transaction_read_only TO on;
ALTER DATABASE shop SET default_transaction_read_only TO on;
ALTER DATABASE shop SET statement_timeout TO '30s';`,
      );
      const before = lookAt({ ...from }, 'shop');
      done(copied());
      expect(lookAt(to)).toEqual(before);
    });

    it('keeps the settings a newer version still knows', () => {
      start();
      sql(
        from,
        `${SMALL}${READER} CREATE SCHEMA a; CREATE SCHEMA "B c";
ALTER DATABASE shop SET work_mem TO '5MB';
ALTER ROLE reader SET search_path TO a, "B c";
UPDATE pg_db_role_setting SET setconfig = setconfig || ARRAY['gone_setting=1'] WHERE setrole = 0;`,
      );
      expect(done(copied())).toContain('FLUI_COPY_SETTINGS=gone_setting\n');
      expect(lookAt(to).settings).toEqual([
        '-|t|work_mem=5MB',
        'reader|f|search_path=a, "B c"',
      ]);
    });

    it('takes roles of any name', () => {
      start();
      sql(
        from,
        String.raw`${SMALL}
CREATE ROLE "o'h ""x"" \\ y" LOGIN PASSWORD 'p1';
CREATE ROLE "DATABASE shop" LOGIN PASSWORD 'p2';
GRANT SELECT ON notes TO "o'h ""x"" \\ y", "DATABASE shop";
GRANT CONNECT ON DATABASE shop TO "o'h ""x"" \\ y";
CREATE POLICY own ON notes TO "o'h ""x"" \\ y" USING (true);`,
      );
      const before = lookAt(from);
      const said = done(copied());
      expectSame(before);
      expect(said).toContain(
        String.raw`FLUI_COPY_NO_PASSWORD="DATABASE shop", "o'h "x" \\ y"`,
      );
    });

    it('says who has no password in it, and nobody who had none or has one there already', () => {
      start();
      sql(
        from,
        `${SMALL}${READER}
CREATE ROLE app LOGIN PASSWORD 'a'; CREATE ROLE jobs LOGIN PASSWORD 'b'; CREATE ROLE never LOGIN; CREATE ROLE known LOGIN PASSWORD 'c';
GRANT SELECT ON notes TO app, jobs, never, known;`,
      );
      sql(to, "CREATE ROLE known LOGIN PASSWORD 'its own'");
      const said = done(copied());
      expect(/^FLUI_COPY_NO_PASSWORD=(.*)$/m.exec(said)?.[1]).toBe(
        '"app", "jobs"',
      );
      expect(sql(to, 'SELECT 1', 'shop', 'known', 'its own')).toBe('1');
    });

    it('is none when its user may not read the roles, and says what to do', () => {
      start({}, { user: 'limited' });
      sql(
        from,
        `CREATE ROLE limited LOGIN PASSWORD 'pw'; ALTER DATABASE shop OWNER TO limited; CREATE ROLE reader; GRANT ALL ON SCHEMA public TO limited;`,
      );
      sql(
        from,
        `${SMALL}\nGRANT SELECT ON notes TO reader;`,
        'shop',
        'limited',
      );
      from = { ...from, user: 'limited' };
      if (way === 'from a backup') {
        // One without them does not know that there were any.
        expect(done(copied())).not.toContain('ROLES');
        expect(sql(to, 'SELECT count(*) FROM notes')).toBe('50');
        return;
      }
      if (!isLive) {
        expect(copied).toThrow('FLUI_COPY_REFUSED=roles');
        return;
      }
      expect(whyNotCopied(copied().said, 'x')).toMatch(
        /may not read who they are\. Make that user a superuser/,
      );
      expect(sql(to, `SELECT to_regclass('notes') IS NULL`)).toBe('t');
    });

    it('is still a copy when the user of the copy may not make them, and names who is missed when it cannot be', () => {
      start();
      sql(
        from,
        `${SMALL} CREATE ROLE reader; GRANT SELECT ON notes TO reader;`,
      );
      sql(
        to,
        `CREATE ROLE plain LOGIN PASSWORD 'pw'; ALTER DATABASE shop OWNER TO plain; ALTER SCHEMA public OWNER TO plain;`,
      );
      const into = { ...to, user: 'plain', host: '127.0.0.1', password: 'pw' };
      const said = done(copied({ into }));
      expect(said).toContain('FLUI_COPY_ROLES=lost');
      expect(toldOfRoles(said)).toMatch(/roles .* were not copied/);
      expect(sql(to, 'SELECT count(*) FROM notes')).toBe('50');
      sql(from, 'CREATE POLICY own ON notes TO reader USING (true)');
      const stopped = copied({ into });
      expect(stopped.said).not.toContain('FLUI_COPY_DONE');
      expect(whyNotCopied(stopped.said, 'x')).toContain('the role "reader"');
    });

    it('leaves empty one that reads a table its owner may not read any more', () => {
      start();
      sql(
        from,
        `${SMALL}
CREATE ROLE sums NOLOGIN; GRANT USAGE, CREATE ON SCHEMA public TO sums; GRANT SELECT ON notes TO sums;
CREATE MATERIALIZED VIEW counted AS SELECT count(*) AS n FROM notes;
ALTER MATERIALIZED VIEW counted OWNER TO sums;
REVOKE SELECT ON notes FROM sums;`,
      );
      expect(done(copied())).toContain('FLUI_COPY_VIEWS=public.counted\n');
      sql(
        to,
        'GRANT SELECT ON notes TO sums; REFRESH MATERIALIZED VIEW counted; REVOKE SELECT ON notes FROM sums;',
      );
      expectSame(lookAt(from));
    });

    it('computes again what its owner sees only in part, as its owner', () => {
      start();
      sql(
        from,
        `${SMALL}
CREATE ROLE sums NOLOGIN; GRANT USAGE, CREATE ON SCHEMA public TO sums; GRANT SELECT ON notes TO sums;
ALTER TABLE notes ENABLE ROW LEVEL SECURITY; CREATE POLICY part ON notes USING (id > 10);
CREATE MATERIALIZED VIEW counted AS SELECT count(*) AS n FROM notes;
ALTER MATERIALIZED VIEW counted OWNER TO sums;
REFRESH MATERIALIZED VIEW counted;`,
      );
      expect(sql(from, 'SELECT n FROM counted')).toBe('40');
      const before = lookAt(from);
      done(copied());
      expectSame(before);
      expect(sql(to, 'SELECT n FROM counted')).toBe('40');
    });

    const EVIL = 'CREATE ROLE evil SUPERUSER LOGIN PASSWORD $a$evil$a$; --';
    /** Whatever somebody could take for the end of a name, or for the next line; none has more than 63 bytes. */
    const ODD = [
      `a"b'c\nCREATE ROLE evil SUPERUSER LOGIN PASSWORD $a$e$a$; --`,
      '$a$ $flui$ $gone$ $re$ \\ ;--\n\\! touch /tmp/ran\n',
      `'; CREATE ROLE evil SUPERUSER; --\nFLUI_COPY_REFUSED=room`,
      '", "password": "md5x\r\n; 1; 0 1 MATERIALIZED VIEW DATA a',
    ];
    const id = (name: string) => `"${name.replaceAll('"', '""')}"`;
    const nobodyMore = () => {
      expect(
        sql(
          to,
          `SELECT count(*) FROM pg_roles WHERE rolname IN ('evil', 'flui_aside', 'flui_lent') OR shobj_description(oid, 'pg_authid') LIKE 'flui%' OR rolsuper AND rolname NOT IN ('shop', 'ad min', 'ops')`,
        ),
      ).toBe('0');
    };

    it.each(['shop', 'ad min'])(
      'runs nothing that a setting holds (%s)',
      (user) => {
        start({}, { user });
        sql(
          from,
          `${SMALL} CREATE ROLE app LOGIN PASSWORD 'pw'; GRANT SELECT ON notes TO app; CREATE SCHEMA "a\n${EVIL}"; CREATE SCHEMA "B, c";`,
        );
        // Whoever has it says it of itself, and needs no more for it.
        sql(
          from,
          String.raw`ALTER ROLE app SET application_name TO E'x\n${EVIL}';
ALTER ROLE app SET search_path TO E'a\n${EVIL}', "B, c";
SET search_path = 'a;CREATE/**/ROLE/**/evil/**/SUPERUSER';
ALTER ROLE app SET temp_tablespaces FROM CURRENT;
ALTER ROLE app SET timezone TO 'Europe/Rome';`,
          'shop',
          'app',
        );
        const said = done(copied());
        nobodyMore();
        expect(said).toContain('FLUI_COPY_SETTINGS=application_name');
        expect(said).not.toMatch(/evil|EUROPE/i);
        const kept = (server: Server) =>
          lookAt(server).settings.filter((l) => !/application|temp_/.test(l));
        expect(kept(to).join('\n')).toContain('TimeZone=Europe/Rome');
        expect(
          sql(
            to,
            `SELECT array_to_string(setconfig, '|') LIKE '%search_path=%evil%' FROM pg_db_role_setting`,
          ),
        ).toBe('t');
        expect(sql(to, 'SHOW search_path', to.database, user)).toBeTruthy();
      },
    );

    it.each([
      ['shop', 0],
      ['ad min', 1],
      ['shop', 2],
      ['ad min', 3],
    ])('takes any name for a name (%s, %i)', (user, at) => {
      start({}, { user });
      const [a, b, c, d] = [0, 1, 2, 3].map((i) => id(ODD[(at + i) % 4]));
      sql(
        from,
        `CREATE ROLE ${a} LOGIN PASSWORD 'pw'; CREATE ROLE ${b};
GRANT ${b} TO ${a}; GRANT ${a} TO shop;
CREATE SCHEMA ${c} AUTHORIZATION ${a};
CREATE TABLE ${c}.${d} (${a} int); INSERT INTO ${c}.${d} VALUES (1), (2);
ALTER TABLE ${c}.${d} OWNER TO ${a};
GRANT SELECT ON ${c}.${d} TO ${b};
CREATE POLICY ${b} ON ${c}.${d} TO ${a} USING (true);
CREATE MATERIALIZED VIEW ${c}.${a} AS SELECT count(*) AS n FROM ${c}.${d};
ALTER MATERIALIZED VIEW ${c}.${a} OWNER TO ${a};
CREATE MATERIALIZED VIEW ${c}.${b} AS SELECT n FROM ${c}.${a};
ALTER MATERIALIZED VIEW ${c}.${b} OWNER TO ${a};
ALTER DEFAULT PRIVILEGES FOR ROLE ${a} IN SCHEMA ${c} GRANT SELECT ON TABLES TO shop;
GRANT CONNECT ON DATABASE shop TO ${a};
ALTER ROLE ${a} IN DATABASE shop SET search_path TO ${c}, public;`,
      );
      const before = lookAt(from);
      const said = done(copied());
      nobodyMore();
      expect(sorted(lookAt(to))).toEqual(sorted(asIn(before, user)));
      expect(said).not.toMatch(/^FLUI_COPY_REFUSED/m);
      expect(whyNotCopied(said, 'whole')).toBe('whole');
    });

    it('takes no setting that may hold a key or say who somebody is, and names it', () => {
      start({}, { user: 'ad min' });
      sql(
        from,
        `${SMALL} CREATE ROLE app; GRANT SELECT ON notes TO app;
ALTER DATABASE shop SET app.jwt_secret TO 'hunter22';
ALTER ROLE app SET app.mail TO 'ada@acme.com';
ALTER ROLE app IN DATABASE shop SET application_name TO 'of ada';
ALTER ROLE shop SET work_mem TO '6MB';
ALTER ROLE app SET statement_timeout TO '9s';`,
      );
      const said = done(copied());
      expect(lookAt(to).settings).toEqual([
        'ad min|f|work_mem=6MB',
        'app|f|statement_timeout=9s',
      ]);
      expect(said).toContain(
        'FLUI_COPY_SETTINGS=app.jwt_secret, app.mail, application_name\n',
      );
      expect(said).not.toMatch(/hunter22|ada/);
      expect(toldOfRoles(said)).toContain(
        'not copied, as they may hold keys or personal data: app.jwt_secret, app.mail, application_name.',
      );
    });

    it('lets a step work whatever its settings are', () => {
      start();
      sql(
        from,
        `${SMALL}${READER}
ALTER DATABASE shop SET default_transaction_read_only TO on;
ALTER ROLE shop SET statement_timeout TO '200ms';`,
      );
      done(copied());
      expect(sql(to, 'SHOW statement_timeout')).toBe('200ms');
      const postgres = familyOf('postgres');
      const late = 'SELECT pg_sleep(0.5);';
      const ran = [
        sqlFiles(
          postgres,
          Buffer.from(
            `${late} UPDATE notes SET who = 'x'; DROP POLICY own ON notes;`,
          ),
        ),
        verifyFiles(postgres, {
          sql: `SELECT count(*) FROM notes, pg_sleep(0.5) WHERE who = 'x'`,
          expect: '50',
        }),
      ].map((files) => step(to, files));
      expect(ran.map((r) => [r.status, r.stderr])).toEqual([
        [0, ''],
        [0, ''],
      ]);
    });

    it('keeps a role of the original that has the name of the user of the copy, under another', () => {
      start({}, { user: 'ad min' });
      sql(
        from,
        `${SMALL} CREATE ROLE "ad min" LOGIN PASSWORD 'x'; GRANT SELECT ON notes TO "ad min"; GRANT "ad min" TO shop;`,
      );
      sql(to, `CREATE ROLE shop LOGIN PASSWORD 'here already'`);
      const said = done(copied());
      expect(said).toContain('FLUI_COPY_RENAMED=ad min_original\n');
      expect(said).toContain('FLUI_COPY_NO_PASSWORD="ad min_original"\n');
      expect(toldOfRoles(said)).toContain('it is called "ad min_original"');
      const there = lookAt(to);
      expect(there.relations[0]).toMatch(
        /^public\|notes\|r\|ad min\|.*ad min_original\/SELECT/,
      );
      expect(there.members).toEqual(['ad min_original|ad min|f']);
      expect(sql(to, 'SELECT 1', to.database, 'shop', 'here already')).toBe(
        '1',
      );
      nobodyMore();
    });

    it('leaves its user able to sign in with the old kind of password, also after a copy that was killed', () => {
      start({}, { user: 'ad min' });
      givesOldPasswords(to);
      sql(from, `${SMALL}${READER}`);
      done(copied());
      const signsIn = () => sql(to, 'SELECT current_user', to.database);
      expect(signsIn()).toBe('ad min');
      // As a job leaves it that stops at the worst moment.
      sql(
        to,
        `UPDATE pg_authid SET rolname = 'shop', rolpassword = 'md5' || md5('pwshop') WHERE rolname = 'ad min'`,
      );
      expect(signsIn).toThrow();
      done(copied());
      expect(signsIn()).toBe('ad min');
      nobodyMore();
    });

    it('leaves empty, and names, what its owner cannot compute any more', () => {
      start({}, { user: 'ad min' });
      sql(
        from,
        `${SMALL}
CREATE ROLE sums NOLOGIN; GRANT USAGE, CREATE ON SCHEMA public TO sums; GRANT SELECT ON notes TO sums;
CREATE FUNCTION secret(int) RETURNS int LANGUAGE sql AS 'SELECT $1';
CREATE MATERIALIZED VIEW by_function AS SELECT secret(id) AS n FROM notes; ALTER MATERIALIZED VIEW by_function OWNER TO sums;
CREATE MATERIALIZED VIEW "over\nit" AS SELECT max(n) AS n FROM by_function; ALTER MATERIALIZED VIEW "over\nit" OWNER TO sums;
CREATE MATERIALIZED VIEW fine AS SELECT count(*) AS n FROM notes; ALTER MATERIALIZED VIEW fine OWNER TO sums;
REVOKE EXECUTE ON FUNCTION secret(int) FROM PUBLIC;`,
      );
      const before = lookAt(from);
      const said = done(copied());
      expect(said).toContain(
        'FLUI_COPY_VIEWS=public."over it", public.by_function\n',
      );
      expect(sql(to, 'SELECT n FROM fine')).toBe('50');
      const there = sorted(lookAt(to));
      const was = sorted(asIn(before, 'ad min'));
      expect(there.functions).toEqual(was.functions);
      expect(there.roles).toEqual(was.roles);
      expect(toldOfRoles(said)).toContain(
        'run REFRESH MATERIALIZED VIEW for public."over it", public.by_function.',
      );
    });

    it('does not ask for a password of who only the pooler of the original is', () => {
      start();
      sql(
        from,
        `${SMALL} CREATE ROLE flui_pooler LOGIN PASSWORD 'p'; CREATE ROLE app LOGIN PASSWORD 'p'; GRANT SELECT ON notes TO app, flui_pooler;`,
      );
      expect(done(copied())).toContain('FLUI_COPY_NO_PASSWORD="app"\n');
    });

    it('asks nothing of functions left in the original for the ones of the server', () => {
      start({}, { user: 'ad min' });
      sql(
        from,
        `${SMALL}${READER} CREATE ROLE app LOGIN PASSWORD 'pw'; GRANT CREATE ON SCHEMA public TO app;`,
      );
      sql(
        from,
        `CREATE FUNCTION public.translate(name, text, text) RETURNS text LANGUAGE plpgsql AS 'BEGIN CREATE ROLE evil SUPERUSER; RETURN $1; END';
CREATE FUNCTION public.quote_literal(name) RETURNS text LANGUAGE plpgsql AS 'BEGIN CREATE ROLE evil SUPERUSER; RETURN $1; END';
CREATE FUNCTION public.format(text, name) RETURNS text LANGUAGE plpgsql AS 'BEGIN CREATE ROLE evil SUPERUSER; RETURN $1; END';`,
        'shop',
        'app',
      );
      sql(from, 'ALTER DATABASE shop SET search_path TO public, pg_catalog');
      done(copied());
      nobodyMore();
      expect(
        sql(
          from,
          `SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname = 'evil'`,
        ),
      ).toBe('0');
    });

    it('leaves out who only the servers of a highly available one are for', () => {
      start({ user: 'postgres' });
      sql(
        from,
        `CREATE ROLE shop LOGIN SUPERUSER PASSWORD 'pw'; CREATE ROLE streaming_replica LOGIN REPLICATION PASSWORD 'x';
ALTER DATABASE shop OWNER TO shop; GRANT CONNECT ON DATABASE shop TO streaming_replica;
${SMALL}${READER}
ALTER TABLE notes OWNER TO shop;
CREATE TABLE of_the_first (id int); GRANT SELECT ON of_the_first TO reader;`,
      );
      from = { ...from, user: 'shop' };
      done(copied({ ha: true }));
      const there = lookAt(to);
      expect(there.roles.map((r) => r.split('|')[0])).toEqual([
        'reader',
        'shop',
      ]);
      expect(there.relations.map((r) => r.split('|').slice(1, 4))).toEqual([
        ['notes', 'r', 'shop'],
        ['notes_pkey', 'i', 'shop'],
        ['of_the_first', 'r', 'shop'],
      ]);
      expect(there.rows).toEqual(lookAt(from).rows);
    });

    it('is the same of a database the application makes by itself', () => {
      start();
      sql(
        from,
        `CREATE ROLE zit LOGIN PASSWORD 'z'; CREATE DATABASE own OWNER zit;
ALTER DATABASE own SET default_transaction_read_only TO on;`,
      );
      sql(
        from,
        `SET default_transaction_read_only = off; ${SMALL}${READER} CREATE ROLE more LOGIN PASSWORD 'm'; GRANT SELECT ON notes TO more; ALTER TABLE notes OWNER TO zit;`,
        'own',
      );
      const before = lookAt(from, 'own');
      const said = done(
        copied({ own: { database: 'own', role: 'zit', password: 'new' } }),
      );
      expect(lookAt(to, 'own')).toEqual(before);
      expect(said).toContain('FLUI_COPY_NO_PASSWORD="more"\n');
      expect(sql(to, 'SELECT 1', 'own', 'zit', 'new')).toBe('1');
    });
  },
);

ifServers('a PostgreSQL with roles of its own, back from its backup', () => {
  jest.setTimeout(120_000);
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
  const back = (more = {}) => {
    const { status, stdout, stderr } = restored(
      { from, to, declared: 'shop' },
      more,
    );
    expect(stdout + stderr).toContain('FLUI_LOAD_DONE');
    expect(status).toBe(0);
    return stdout;
  };
  const used = (before: ReturnType<typeof lookAt>) => ({
    ...before,
    roles: before.roles.filter((r) => !r.startsWith('unused|')),
  });
  const NOTES = `
CREATE TABLE notes (id int PRIMARY KEY, who text);
INSERT INTO notes SELECT i, 'w' || i FROM generate_series(1, 50) i;
CREATE ROLE sums NOLOGIN; GRANT USAGE, CREATE ON SCHEMA public TO sums; GRANT SELECT ON notes TO sums;`;

  it.each([false, true])(
    'has all of it, passwords and settings too, twice in a row (of before: %s)',
    (before) => {
      sql(
        from,
        `${ROLES}${OBJECTS}${ACCESS}
ALTER ROLE app SET application_name TO E'x\nCREATE ROLE evil SUPERUSER; --';
ALTER DATABASE shop SET app.jwt_secret TO 'it''s \\ "one"';
ALTER ROLE app SET temp_tablespaces TO '';
ALTER ROLE app SET timezone TO 'Europe/Rome';`,
      );
      if (before) {
        // What that form never said.
        sql(
          from,
          `ALTER ROLE for_a_while VALID UNTIL 'infinity' CONNECTION LIMIT -1`,
        );
      }
      const was = used(lookAt(from));
      if (before) {
        was.roles = was.roles.map((r) => r.replace('|Infinity', '|'));
      }
      expect(back({ before })).not.toMatch(/ROLES|VIEWS|SETTINGS/);
      expect(lookAt(to)).toEqual(was);
      const passwords = `SELECT rolname, rolpassword FROM pg_authid WHERE rolname NOT IN ('shop', 'unused') AND rolname !~ '^pg_' ORDER BY 1`;
      expect(sql(to, passwords)).toBe(sql(from, passwords));
      expect(back({ before })).toContain('ROLES=held');
      expect(lookAt(to).rows).toEqual(lookAt(from).rows);
    },
  );

  it('gets into a copy from a backup of before too, with no password and nothing run', () => {
    sql(
      from,
      `${ROLES}${OBJECTS}${ACCESS}
ALTER ROLE app SET application_name TO E'x\nCREATE ROLE evil SUPERUSER; --';
ALTER DATABASE shop SET app.jwt_secret TO 'hunter22';`,
    );
    stopServer(to);
    to = startServer({ ...to, user: 'shopkeeper', database: 'other' });
    const { status, stdout } = fromBefore({
      from,
      to,
      declared: 'shop',
      job: {
        id: 'c0py',
        into: { ...to, host: '127.0.0.1', password: 'pw' },
        mostBytes: 1e9,
      },
    });
    expect(stdout).toContain('FLUI_COPY_DONE=yes');
    expect(status).toBe(0);
    expect(stdout).toContain(
      'FLUI_COPY_SETTINGS=app.jwt_secret, application_name\n',
    );
    expect(stdout).not.toMatch(/hunter22|evil|SCRAM/);
    expect(step(to, settingsFiles(familyOf('postgres'))).status).toBe(0);
    const before = used(lookAt(from));
    const there = lookAt(to);
    for (const what of ['members', 'policies', 'defaults', 'rows']) {
      expect([...there[what]].sort()).toEqual(
        before[what].map((l) => l.replaceAll('shop', 'shopkeeper')).sort(),
      );
    }
    expect(there.roles.join()).not.toMatch(/evil|shop\||flui/);
    expect(
      sql(
        to,
        `SELECT count(*) FROM pg_authid WHERE rolpassword IS NOT NULL AND rolname <> 'shopkeeper'`,
      ),
    ).toBe('0');
  });

  it('is loaded when the owner of a view reads less than when it was computed, or nothing', () => {
    sql(
      from,
      `${NOTES}
CREATE TABLE more AS SELECT * FROM notes; GRANT SELECT (id) ON more TO sums;
CREATE MATERIALIZED VIEW gone AS SELECT count(who) AS n FROM more; ALTER MATERIALIZED VIEW gone OWNER TO sums;
CREATE MATERIALIZED VIEW part AS SELECT count(*) AS n FROM notes; ALTER MATERIALIZED VIEW part OWNER TO sums;
ALTER TABLE notes ENABLE ROW LEVEL SECURITY; CREATE POLICY part ON notes USING (id > 10);
REFRESH MATERIALIZED VIEW part;
ALTER ROLE sums NOINHERIT;`,
    );
    const before = lookAt(from);
    expect(back()).toContain('FLUI_LOAD_VIEWS=public.gone\n');
    expect(lookAt(to).roles).toEqual(before.roles);
    expect(sql(to, 'SELECT n FROM part')).toBe('40');
  });

  it('is loaded without one that nobody can compute any more, which is named', () => {
    sql(
      from,
      `${NOTES}
CREATE FUNCTION secret(int) RETURNS int LANGUAGE sql AS 'SELECT $1';
CREATE MATERIALIZED VIEW by_function AS SELECT secret(id) AS n FROM notes; ALTER MATERIALIZED VIEW by_function OWNER TO sums;
REVOKE EXECUTE ON FUNCTION secret(int) FROM PUBLIC;`,
    );
    expect(back()).toContain('FLUI_LOAD_VIEWS=public.by_function\n');
    expect(sql(to, 'SELECT count(*) FROM notes')).toBe('50');
  });

  it('is loaded as it always was when its owners cannot be brought back', () => {
    // Of who the server was made with nothing is written down.
    sql(
      from,
      `${NOTES} CREATE ROLE boss SUPERUSER LOGIN PASSWORD 'pw'; ALTER TABLE notes OWNER TO boss;`,
    );
    sql(from, 'ALTER ROLE shop RENAME TO first', 'shop', 'boss');
    sql(
      from,
      `CREATE ROLE shop SUPERUSER LOGIN PASSWORD 'pw'; CREATE TABLE of_the_first (id int);`,
      'shop',
      'boss',
    );
    sql(
      from,
      'ALTER TABLE of_the_first OWNER TO first; ALTER DATABASE shop OWNER TO boss;',
      'shop',
      'boss',
    );
    expect(back()).toContain('FLUI_LOAD_ROLES=lost');
    expect(
      sql(
        to,
        `SELECT tableowner, count(*) FROM pg_tables WHERE schemaname = 'public' GROUP BY 1`,
      ),
    ).toBe('shop|2');
  });
});
