import { Server, inside } from './postgres-servers';

/** Real MariaDB servers, each in a container with the tools of its version. */
const at = ({ port }: Server) => `/tmp/flui-maria-${port}`;

const must = (ran: ReturnType<typeof inside>): string => {
  if (ran.status !== 0) throw new Error(`${ran.stderr}\n${ran.stdout}`);
  return ran.stdout.trimEnd();
};

/** As whoever is asked for, with a password every account of a test has. */
export function asked(
  server: Server,
  text: string,
  as = 'root',
  password = 'pw',
): ReturnType<typeof inside> {
  const { container, port, database } = server;
  return inside(
    container,
    [
      'mariadb',
      ...'--no-defaults -h 127.0.0.1 -N -B --default-character-set=utf8mb4'.split(
        ' ',
      ),
      `-P${port}`,
      `-u${as}`,
      database,
    ],
    { as: 'mysql', input: text, env: { MYSQL_PWD: password } },
  );
}

export const sql = (...what: Parameters<typeof asked>): string =>
  must(asked(...what));

export function startServer(server: Server, more = ''): Server {
  const { container, port } = server;
  const dir = at(server);
  must(
    inside(
      container,
      [
        'bash',
        '-ec',
        `rm -rf ${dir}; mkdir ${dir}
mariadb-install-db --no-defaults --datadir=${dir}/data --auth-root-authentication-method=normal --skip-test-db > ${dir}/made.log 2>&1
setsid mariadbd --no-defaults --datadir=${dir}/data --port=${port} --socket=${dir}/s --bind-address=127.0.0.1 --innodb-buffer-pool-size=32M --innodb-flush-log-at-trx-commit=0 --skip-log-bin ${more} > ${dir}/log 2>&1 < /dev/null &
for i in $(seq 60); do mariadb-admin --no-defaults -S ${dir}/s -u root ping > /dev/null 2>&1 && break; sleep 0.5; done
mariadb --no-defaults -S ${dir}/s -u root -e "CREATE USER root@'%' IDENTIFIED BY 'pw'; GRANT ALL ON *.* TO root@'%' WITH GRANT OPTION; ALTER USER root@localhost IDENTIFIED BY 'pw'"`,
      ],
      { as: 'mysql' },
    ),
  );
  return server;
}

export function stopServer(server: Server): void {
  const dir = at(server);
  inside(
    server.container,
    [
      'bash',
      '-c',
      `mariadb-admin --no-defaults -S ${dir}/s -u root -ppw shutdown > /dev/null 2>&1; rm -rf ${dir}`,
    ],
    { as: 'mysql' },
  );
}

/** What the client writes of a value, as it was. */
const unescaped = (text: string) =>
  text.replaceAll(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c));
const named = (text: string) =>
  `'${text.replaceAll(/['\\]/g, String.raw`\$&`)}'`;

/** As its image leaves it at first start: the database, and the user of the applications. */
export function afresh(server: Server): void {
  const { user } = server;
  const system = { ...server, database: 'mysql' };
  const old = sql(
    system,
    `SELECT CONCAT('DROP DATABASE \`', REPLACE(schema_name, '\`', '\`\`'), '\`;') FROM information_schema.schemata WHERE schema_name NOT IN ('mysql', 'sys', 'information_schema', 'performance_schema');
SELECT CONCAT('DROP ', IF(is_role = 'Y', 'ROLE ', 'USER '), QUOTE(User), IF(is_role = 'Y', '', CONCAT('@', QUOTE(Host))), ';') FROM user WHERE User NOT IN ('root', 'mariadb.sys', 'PUBLIC');`,
  );
  sql(
    system,
    `${unescaped(old)}
CREATE DATABASE shop; CREATE USER ${named(user)}@'%' IDENTIFIED BY 'pw'; GRANT ALL ON shop.* TO ${named(user)}@'%';`,
  );
}

const DATABASE = `table_schema = 'shop'`;
/** Who there is, what they may do, what runs as whom, and the rows. */
export function lookAt(server: Server): Record<string, string> {
  const accounts = sql(
    server,
    `SELECT CONCAT('SHOW CREATE USER ', QUOTE(User), '@', QUOTE(Host), ';SHOW GRANTS FOR ', QUOTE(User), '@', QUOTE(Host), ';') FROM mysql.user WHERE is_role = 'N' ORDER BY User, Host`,
  );
  return {
    accounts: sql(server, unescaped(accounts)),
    things: sql(
      server,
      `SELECT 'view', table_name, definer, security_type FROM information_schema.views WHERE ${DATABASE} ORDER BY 2;
SELECT 'trigger', trigger_name, definer FROM information_schema.triggers WHERE trigger_schema = 'shop' ORDER BY 2;
SELECT 'routine', routine_name, routine_type, definer FROM information_schema.routines WHERE routine_schema = 'shop' ORDER BY 2;
SELECT 'event', event_name, definer, status FROM information_schema.events WHERE event_schema = 'shop' ORDER BY 2;`,
    ),
    rows: sql(server, `SELECT * FROM t ORDER BY id; SELECT * FROM log`),
  };
}
