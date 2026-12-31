jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import {
  Copying,
  WAYS,
  fromUntold,
  lookedAt,
  restored,
} from '../../testing/postgres-copies';
import type { Server } from '../../testing/postgres-servers';
import {
  afresh,
  asked,
  lookAt,
  sql,
  startServer,
  stopServer,
} from '../../testing/mariadb-servers';
import { notLoaded } from '../../../backups/services/logical-dump-postgres.util';
import {
  factsIn,
  toldOfRoles,
  whyNotCopied,
  whyRefused,
} from './copy-scripts.core';

/**
 * The real scripts between two real servers: what a view, a trigger, a procedure
 * and an event of somebody else do in the copy, and what nobody can do there.
 *
 *   podman run -d --name flui-from --network none docker.io/library/mariadb:10.11 sleep infinity
 *   podman run -d --name flui-to --network container:flui-from docker.io/library/mariadb:11 sleep infinity
 *   FLUI_TEST_MARIADB_FROM=flui-from FLUI_TEST_MARIADB_TO=flui-to pnpm exec jest copied-definers.mariadb
 */
const { FLUI_TEST_MARIADB_FROM: FROM, FLUI_TEST_MARIADB_TO: TO } = process.env;
const ifServers = FROM && TO ? describe : describe.skip;

const TABLES = `
CREATE TABLE t (id int PRIMARY KEY, n int); CREATE TABLE log (id int);
INSERT INTO t VALUES (1, 1), (2, 2);`;
/** Of an account that no application signs in with. */
const OF_JOBS = `
CREATE USER jobs@'%' IDENTIFIED BY 'jobs-pw';
GRANT SELECT, INSERT, EXECUTE, TRIGGER, EVENT ON shop.* TO jobs@'%';
CREATE DEFINER=jobs@'%' VIEW seen AS SELECT count(*) AS n FROM t;
CREATE DEFINER=jobs@'%' TRIGGER told AFTER INSERT ON t FOR EACH ROW INSERT INTO log VALUES (NEW.id);
CREATE DEFINER=jobs@'%' PROCEDURE counted() SELECT count(*) FROM t;
CREATE DEFINER=jobs@'%' FUNCTION most() RETURNS int READS SQL DATA RETURN (SELECT max(id) FROM t);
CREATE DEFINER=jobs@'%' EVENT ticks ON SCHEDULE EVERY 1 SECOND DO INSERT INTO log VALUES (77);`;
/** What a plain user leaves in a name or a body, for whoever reads it as a statement. */
const EVIL = `x\nCREATE USER evil@'%'; GRANT ALL ON *.* TO evil@'%';\n-- x`;

const pause = (seconds: number) =>
  new Promise((done) => setTimeout(done, seconds * 1000));

ifServers('the accounts the things of a MariaDB run as', () => {
  jest.setTimeout(180_000);
  let from: Server;
  let to: Server;
  let root: boolean;
  const names = { database: 'shop' };

  beforeAll(() => {
    startServer({ container: FROM, port: 6201, user: 'shop', ...names });
    startServer(
      { container: TO, port: 6202, user: 'demo', ...names },
      '--event-scheduler=ON',
    );
  });
  afterAll(() => {
    for (const server of [from, to]) if (server) stopServer(server);
  });
  beforeEach(() => start());

  /** With the users of the applications the two are installed with. */
  function start(user = 'shop', copy = 'demo'): void {
    root = true;
    from = { container: FROM, port: 6201, user, ...names };
    to = { container: TO, port: 6202, user: copy, ...names };
    afresh(from);
    afresh(to);
  }
  const copying = (as = root ? 'root' : to.user): Copying => ({
    from,
    to,
    declared: 'shop',
    mariadb: { root },
    job: {
      id: 'x',
      mostBytes: 1e9,
      into: {
        host: '127.0.0.1',
        port: to.port,
        user: as,
        password: 'pw',
        database: 'shop',
        app: to.user,
      },
    },
  });
  const done = (ran: ReturnType<(typeof WAYS)[string]>): string => {
    const said = ran.stdout + ran.stderr;
    expect([ran.status, said]).toEqual([
      0,
      expect.stringContaining('FLUI_COPY_DONE=yes'),
    ]);
    return said;
  };
  const grantsOf = (server: Server, who: string) =>
    sql(server, `SHOW GRANTS FOR ${who}`)
      .split('\n')
      .map((line) => line.replace(/ IDENTIFIED .*$/, ''))
      .sort();

  it('names the other databases that hold something, which are not copied', () => {
    const leftOut = () => factsIn(lookedAt(copying()).stdout)?.leftOut;
    sql(from, `${TABLES} CREATE DATABASE nothing_in_it;`);
    expect(leftOut()).toEqual([]);
    sql(
      from,
      'CREATE DATABASE books; CREATE TABLE books.b (id int); CREATE DATABASE `old shop`; CREATE TABLE `old shop`.o (id int); CREATE DATABASE SHOP; CREATE TABLE SHOP.s (id int);',
    );
    expect(leftOut()?.sort()).toEqual(['SHOP', 'books', 'old shop']);
    done(WAYS['from the original'](copying()));
    expect(sql(to, 'SHOW DATABASES')).not.toContain('books');
  });

  it('does not wait for work that holds a table of another database', async () => {
    sql(from, `${TABLES} CREATE DATABASE books;`);
    sql(
      from,
      'SET GLOBAL event_scheduler = ON; CREATE EVENT books.slow ON SCHEDULE AT NOW() DO CREATE TABLE books.big AS SELECT SLEEP(20) AS n;',
    );
    await pause(2);
    const busy = () =>
      sql(
        from,
        "SELECT count(*) FROM information_schema.processlist WHERE info LIKE 'CREATE TABLE books.big%'",
      );
    expect(busy()).toBe('1');
    const looked = lookedAt(copying());
    expect([looked.status, factsIn(looked.stdout)?.tables]).toEqual([0, 2]);
    expect(busy()).toBe('1');
    sql(from, 'SET GLOBAL event_scheduler = OFF');
  });

  describe.each(Object.keys(WAYS))('%s', (way) => {
    const copied = (as?: string) => WAYS[way](copying(as));

    it('makes them again, so that all of it works, and lets nobody in as one of them', async () => {
      sql(from, TABLES + OF_JOBS);
      const before = lookAt(from);
      expect(toldOfRoles(done(copied()))).toMatch(
        /^Nobody can sign in as these accounts, .*: "jobs@%"\. .* unlock it\.$/,
      );
      expect(lookAt(from)).toEqual(before);
      expect(lookAt(to).things).toBe(before.things);
      expect(grantsOf(to, `jobs@'%'`)).toEqual(grantsOf(from, `jobs@'%'`));
      expect(
        sql(to, 'INSERT INTO t VALUES (9, 9); SELECT * FROM seen', 'demo'),
      ).toBe('3');
      expect(sql(to, 'CALL counted(); SELECT most()', 'demo')).toBe('3\n9');
      expect(sql(to, 'SELECT count(*) FROM log WHERE id = 9')).toBe('1');
      await pause(3);
      expect(
        Number(sql(to, 'SELECT count(*) FROM log WHERE id = 77')),
      ).toBeGreaterThan(0);
      for (const password of ['jobs-pw', '', 'pw', 'invalid']) {
        expect(asked(to, 'SELECT 1', 'jobs', password).status).not.toBe(0);
      }
      expect(sql(to, `SHOW CREATE USER jobs@'%'`)).toMatch(/ACCOUNT LOCK/);
    });

    it('gives them what they have on a table, a column or a procedure, and nothing more', () => {
      sql(
        from,
        `${TABLES} CREATE TABLE \`odd \`\`one\` (\`a b\` int);
CREATE USER part@'10.%' IDENTIFIED BY 'x', near@'%' IDENTIFIED BY 'x';
CREATE DEFINER=root@localhost PROCEDURE counted() SELECT count(*) FROM t;
GRANT SELECT, UPDATE (n) ON shop.t TO part@'10.%'; GRANT INSERT (\`a b\`), DELETE ON shop.\`odd \`\`one\` TO part@'10.%';
GRANT EXECUTE, ALTER ROUTINE ON PROCEDURE shop.counted TO part@'10.%';
CREATE DEFINER=part@'10.%' VIEW seen AS SELECT n FROM t;
GRANT ALL ON \`%\`.* TO near@'%'; GRANT SELECT ON shop.* TO near@'%';
CREATE DEFINER=near@'%' VIEW nearest AS SELECT n FROM t;`,
      );
      const said = done(copied());
      expect(grantsOf(to, `part@'10.%'`)).toEqual(
        grantsOf(from, `part@'10.%'`),
      );
      expect(sql(to, 'SELECT * FROM seen', 'demo')).toBe('1\n2');
      expect(grantsOf(to, `near@'%'`)).toEqual([
        'GRANT SELECT ON `shop`.* TO `near`@`%`',
        'GRANT USAGE ON *.* TO `near`@`%`',
      ]);
      expect(toldOfRoles(said)).toContain('"near@%"');
    });

    it('leaves out what they may do elsewhere, and says it', () => {
      sql(
        from,
        `${TABLES} CREATE DATABASE other; CREATE USER boss@localhost IDENTIFIED BY 'x', wide@'%' IDENTIFIED BY 'x';
GRANT ALL ON *.* TO boss@localhost WITH GRANT OPTION;
GRANT SELECT ON shop.* TO wide@'%' WITH GRANT OPTION; GRANT ALL ON other.* TO wide@'%'; GRANT SELECT ON mysql.* TO wide@'%';
CREATE DEFINER=boss@localhost VIEW a AS SELECT * FROM t; CREATE DEFINER=wide@'%' VIEW b AS SELECT * FROM t;`,
      );
      const told = toldOfRoles(done(copied()));
      expect(told).toMatch(
        /may do more in the original .*: "boss@localhost", "wide@%"\.$/,
      );
      const boss = grantsOf(to, 'boss@localhost');
      expect(boss).toHaveLength(2);
      expect(boss[0]).toMatch(/^GRANT .* ON `shop`\.\* TO `boss`@`localhost`$/);
      expect(boss[1]).toBe('GRANT USAGE ON *.* TO `boss`@`localhost`');
      expect(grantsOf(to, `wide@'%'`)).toEqual([
        'GRANT SELECT ON `shop`.* TO `wide`@`%`',
        'GRANT USAGE ON *.* TO `wide`@`%`',
      ]);
      expect(
        sql(to, 'SELECT count(*) FROM a UNION ALL SELECT count(*) FROM b'),
      ).toBe('2\n2');
    });

    it('gives what is of the applications to who they are in the copy, and leaves root and who is there alone', () => {
      sql(
        from,
        `${TABLES} CREATE USER known@'%' IDENTIFIED BY 'theirs', shop@localhost IDENTIFIED BY 'x'; GRANT ALL ON shop.* TO known@'%', shop@localhost;
CREATE DEFINER=shop@'%' VIEW seen AS SELECT count(*) AS n FROM t;
CREATE DEFINER=shop@'%' TRIGGER told AFTER INSERT ON t FOR EACH ROW INSERT INTO log VALUES (NEW.id);
CREATE DEFINER=shop@'%' PROCEDURE counted() SELECT 'CREATE DEFINER=\`shop\`@\`%\` x', count(*) FROM t;
CREATE DEFINER=shop@'%' EVENT ticks ON SCHEDULE EVERY 1 DAY DO INSERT INTO log VALUES (77);
CREATE DEFINER=shop@localhost VIEW other AS SELECT count(*) AS n FROM t;
CREATE DEFINER=root@localhost PROCEDURE of_root() SELECT CURRENT_USER();
CREATE DEFINER=known@'%' VIEW theirs AS SELECT count(*) AS n FROM t;`,
      );
      sql(
        to,
        `CREATE USER known@'%' IDENTIFIED BY 'its own'; GRANT SELECT ON shop.* TO known@'%'`,
      );
      const accounts = () =>
        sql(
          to,
          `SHOW CREATE USER known@'%'; SHOW GRANTS FOR known@'%'; SHOW GRANTS FOR root@localhost; SHOW GRANTS FOR demo@'%'`,
        );
      const before = accounts();
      expect(toldOfRoles(done(copied()))).toMatch(
        /^Nobody can sign in as these accounts, [^"]*: "shop@localhost"\. [^"]*$/,
      );
      expect(accounts()).toBe(before);
      expect(lookAt(to).things).toBe(
        lookAt(from).things.replaceAll('shop@%', 'demo@%'),
      );
      expect(
        sql(
          to,
          `SELECT count(*) FROM mysql.user WHERE User = 'shop' AND Host = '%'`,
        ),
      ).toBe('0');
      expect(
        sql(
          to,
          'INSERT INTO t VALUES (9, 9); SELECT * FROM seen; CALL counted()',
          'demo',
        ),
      ).toBe('3\nCREATE DEFINER=`shop`@`%` x\t3');
    });

    it('gives to who they are in the copy what was made under ANSI_QUOTES too', () => {
      const ansi = `SET sql_mode = 'ANSI_QUOTES';`;
      sql(
        from,
        `${TABLES} ${ansi}
CREATE DEFINER=shop@'%' VIEW seen AS SELECT count(*) AS n FROM t;
CREATE DEFINER=shop@'%' TRIGGER told AFTER INSERT ON t FOR EACH ROW INSERT INTO log VALUES (NEW.id);
CREATE DEFINER=shop@'%' PROCEDURE counted() SELECT count(*) AS "all" FROM "t";
CREATE DEFINER=shop@'%' EVENT ticks ON SCHEDULE EVERY 1 DAY DO INSERT INTO log VALUES (77);`,
      );
      expect(toldOfRoles(done(copied()))).toBe('');
      expect(lookAt(to).things).toBe(
        lookAt(from).things.replaceAll('shop@%', 'demo@%'),
      );
      expect(
        sql(to, 'INSERT INTO t VALUES (9, 9); CALL counted()', 'demo'),
      ).toBe('3');
      expect(sql(to, 'SELECT count(*) FROM log WHERE id = 9')).toBe('1');
    });

    it('takes no name for one that differs in a capital', () => {
      sql(
        from,
        `${TABLES} CREATE TABLE A (id int, n int); CREATE TABLE a (id int);
CREATE DATABASE Shop; CREATE TABLE Shop.t (id int);
CREATE USER jobs@'%' IDENTIFIED BY 'x', Jobs@'%' IDENTIFIED BY 'x', far@'%' IDENTIFIED BY 'x';
GRANT SELECT ON shop.* TO jobs@'%'; GRANT DELETE ON shop.* TO Jobs@'%';
GRANT INSERT ON shop.A TO jobs@'%'; GRANT UPDATE ON shop.a TO jobs@'%'; GRANT UPDATE (N) ON shop.A TO Jobs@'%';
GRANT ALL ON Shop.* TO jobs@'%', far@'%';
CREATE DEFINER=jobs@'%' VIEW v AS SELECT * FROM t; CREATE DEFINER=Jobs@'%' VIEW w AS SELECT 1;
CREATE DEFINER=far@'%' VIEW Shop.v AS SELECT 1; CREATE DEFINER=far@'%' PROCEDURE Shop.p() SELECT 1;`,
      );
      const told = toldOfRoles(done(copied()));
      expect(grantsOf(to, `jobs@'%'`)).toEqual(
        grantsOf(from, `jobs@'%'`).filter((g) => !g.includes('`Shop`')),
      );
      expect(grantsOf(to, `Jobs@'%'`)).toEqual(grantsOf(from, `Jobs@'%'`));
      expect(
        sql(to, `SELECT count(*) FROM mysql.user WHERE User = 'far'`),
      ).toBe('0');
      expect(told).not.toContain('far');
      expect(told).toMatch(/^Nobody .*"Jobs@%".* unlock it\. /);
      expect(told).toMatch(/may do more in the original [^"]*: "jobs@%"\.$/);
    });

    it('copies what runs as somebody who is no longer there, and says it', () => {
      sql(
        from,
        `${TABLES} CREATE USER left_us@'%' IDENTIFIED BY 'x'; CREATE DEFINER=left_us@'%' PROCEDURE theirs() SELECT 1; DROP USER left_us@'%';`,
      );
      expect(toldOfRoles(done(copied()))).toMatch(
        /did not exist in the original either: "left_us@%"/,
      );
      expect(lookAt(to).things).toBe(lookAt(from).things);
      expect(
        sql(to, `SELECT count(*) FROM mysql.user WHERE User = 'left_us'`),
      ).toBe('0');
    });

    it('reads nothing in a name, and lets no name say how it went', () => {
      const names = [EVIL, `y'"\`\\z`, 'z\nFLUI_COPY_DONE=no', 'à|b'];
      const quoted = names.map(
        (n) =>
          `'${n.replaceAll('\\', '\\\\').replaceAll("'", "''").replaceAll('\n', '\\n')}'@'%'`,
      );
      sql(
        from,
        TABLES +
          quoted
            .map(
              (who, n) =>
                `CREATE USER ${who} IDENTIFIED BY 'x'; GRANT SELECT, EXECUTE ON shop.* TO ${who}; CREATE DEFINER=${who} PROCEDURE p${n}() SELECT count(*) FROM t;`,
            )
            .join('\n'),
      );
      const said = done(copied());
      expect(said).not.toMatch(/^FLUI_COPY_DONE=no/m);
      expect(lookAt(to).things).toBe(lookAt(from).things);
      expect(
        sql(to, `SELECT count(*) FROM mysql.user WHERE User = 'evil'`),
      ).toBe('0');
      for (const n of names.keys()) {
        expect(sql(to, `CALL p${n}()`, 'demo')).toBe('2');
      }
    });

    it('takes what is of the applications without the password of root', () => {
      root = false;
      sql(
        from,
        `${TABLES} GRANT PROCESS ON *.* TO shop@'%';
CREATE DEFINER=shop@'%' VIEW seen AS SELECT count(*) AS n FROM t;
CREATE DEFINER=shop@'%' PROCEDURE counted() SELECT count(*) FROM t;`,
      );
      done(copied());
      const all = lookAt(from).things.replaceAll('shop@%', 'demo@%');
      // The dump of an ordinary backup has no procedure without root.
      if (way === 'from a backup') {
        expect(lookAt(to).things).toBe(all.split('\n')[0]);
        return;
      }
      expect(lookAt(to).things).toBe(all);
      expect(sql(to, 'CALL counted()', 'demo')).toBe('2');
    });
  });

  it('is refused before anything is copied without the password of root', () => {
    root = false;
    sql(from, `${TABLES + OF_JOBS} GRANT PROCESS ON *.* TO shop@'%';`);
    const { stdout } = lookedAt(copying());
    expect(whyRefused(stdout)).toMatch(
      /runs as "jobs@%".*MARIADB_ROOT_PASSWORD/,
    );
    const ran = WAYS['from the original'](copying());
    expect(ran.status).not.toBe(0);
    expect(whyNotCopied(ran.stdout + ran.stderr, '')).toContain('"jobs@%"');
    expect(sql(to, 'SHOW TABLES')).toBe('');
  });

  it('makes nobody when a backup is restored as any other, and says who is missing', () => {
    sql(from, TABLES + OF_JOBS);
    const { job: _, ...plain } = copying();
    const accounts = () => sql(to, 'SELECT User, Host FROM mysql.user');
    const before = accounts();
    const ran = restored(plain);
    expect([ran.status, ran.stdout]).toEqual([
      0,
      expect.stringContaining('FLUI_LOAD_DONE'),
    ]);
    expect(notLoaded(ran.stdout)).toMatch(/on the server: "jobs@%"\.$/);
    expect(accounts()).toBe(before);
    const { things, rows } = lookAt(from);
    expect(lookAt(to)).toMatchObject({ things, rows });
    expect(notLoaded(restored({ ...plain, to: from }).stdout)).toBeNull();
  });

  it('goes in from a backup that does not say who they are, and says who is missing', () => {
    sql(from, TABLES + OF_JOBS);
    const ran = fromUntold(copying());
    expect(toldOfRoles(done(ran))).toMatch(
      /does not say what these accounts may do.*"jobs@%"/,
    );
    expect(sql(to, 'SELECT count(*) FROM t')).toBe('2');
  });
});

ifServers('the same between servers that know no capitals in a name', () => {
  jest.setTimeout(180_000);
  const names = { database: 'Shop' };
  const from: Server = { container: FROM, port: 6203, user: 'shop', ...names };
  const to: Server = { container: TO, port: 6204, user: 'demo', ...names };

  beforeAll(() => {
    for (const server of [from, to]) {
      startServer(server, '--lower-case-table-names=1');
    }
  });
  afterAll(() => {
    for (const server of [from, to]) stopServer(server);
  });

  it.each(Object.keys(WAYS))('loses no right, %s', (way) => {
    for (const server of [from, to]) afresh(server);
    sql(
      from,
      `${TABLES} CREATE TABLE Orders (id int, Total int);
CREATE DEFINER=root@localhost PROCEDURE Counted() SELECT count(*) FROM t;
CREATE USER jobs@'%' IDENTIFIED BY 'x', wide@'%' IDENTIFIED BY 'x';
GRANT SELECT ON Shop.* TO jobs@'%'; GRANT INSERT, UPDATE (total) ON SHOP.ORDERS TO jobs@'%';
GRANT EXECUTE ON PROCEDURE SHOP.COUNTED TO jobs@'%'; GRANT SELECT ON \`SH%\`.* TO wide@'%';
CREATE DEFINER=jobs@'%' VIEW V AS SELECT * FROM T; CREATE DEFINER=wide@'%' VIEW X AS SELECT * FROM T;`,
    );
    const { status, stdout, stderr } = WAYS[way]({
      from,
      to,
      declared: 'Shop',
      mariadb: { root: true },
      job: {
        id: 'x',
        mostBytes: 1e9,
        into: {
          host: '127.0.0.1',
          port: to.port,
          user: 'root',
          password: 'pw',
          database: 'Shop',
          app: to.user,
        },
      },
    });
    expect([status, stdout + stderr]).toEqual([
      0,
      expect.stringContaining('FLUI_COPY_DONE=yes'),
    ]);
    expect(toldOfRoles(stdout + stderr)).not.toMatch(/may do more.*jobs/);
    const grants = (server: Server) =>
      sql(server, `SHOW GRANTS FOR jobs@'%'`).replace(/ IDENTIFIED .*/, '');
    expect(grants(to)).toBe(grants(from));
    expect(grants(to).split('\n')).toHaveLength(4);
    expect(sql(to, `SELECT count(*) FROM v; SELECT count(*) FROM x`)).toBe(
      '2\n2',
    );
  });
});
