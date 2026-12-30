import { spawnSync } from 'node:child_process';

/**
 * Real servers for what a stand-in cannot prove. Each container has the tools of
 * one version and reaches the others on its loopback; a server lives in it for
 * one test.
 */
const TOOL = process.env.FLUI_TEST_CONTAINER_TOOL ?? 'podman';

export interface Server {
  container: string;
  port: number;
  user: string;
  database: string;
}

export function inside(
  container: string,
  command: string[],
  { input = '', env = {} as Record<string, string>, as = 'postgres' } = {},
) {
  return spawnSync(
    TOOL,
    [
      'exec',
      '-i',
      '-u',
      as,
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      container,
      ...command,
    ],
    { input, encoding: 'utf8', timeout: 120_000, maxBuffer: 1 << 26 },
  );
}

const must = (ran: ReturnType<typeof inside>): string => {
  if (ran.status !== 0) throw new Error(`${ran.stderr}\n${ran.stdout}`);
  return ran.stdout.trim();
};

export function startServer(server: Server): Server {
  const { container, port, user, database } = server;
  const at = `/tmp/flui-pg-${port}`;
  must(
    inside(container, [
      'bash',
      '-ec',
      // Made once for each user, and copied: that takes a fifth of the time.
      `rm -rf ${at}
MADE=/tmp/flui-made-$(printf %s "$0" | md5sum | cut -c1-32)
if [ ! -d "$MADE" ]; then
  printf pw > ${at}.pw
  initdb -D ${at} -U "$0" --pwfile=${at}.pw -A scram-sha-256 -E UTF8 --locale=C --no-sync > /dev/null
  mv ${at} "$MADE"
fi
cp -a "$MADE" ${at}
pg_ctl -D ${at} -w -l ${at}.log -o "-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp -c fsync=off -c shared_buffers=16MB" start > /dev/null`,
      user,
    ]),
  );
  if (database !== 'postgres') {
    sql(
      server,
      `CREATE DATABASE "${database.replaceAll('"', '""')}"`,
      'postgres',
    );
  }
  return server;
}

/** The old kind of password, which is checked together with the name. */
export function givesOldPasswords(server: Server): void {
  const at = `/tmp/flui-pg-${server.port}`;
  must(
    inside(server.container, [
      'bash',
      '-ec',
      `sed -i s/scram-sha-256/md5/ ${at}/pg_hba.conf; pg_ctl -D ${at} reload > /dev/null`,
    ]),
  );
  sql(
    server,
    `SET password_encryption = 'md5'; ALTER ROLE "${server.user}" PASSWORD 'pw'`,
  );
}

export function stopServer({ container, port }: Server): void {
  inside(container, [
    'bash',
    '-c',
    `pg_ctl -D /tmp/flui-pg-${port} -m immediate stop > /dev/null 2>&1; rm -rf /tmp/flui-pg-${port}*`,
  ]);
}

export function sql(
  { container, port, user, database }: Server,
  text: string,
  on = database,
  as = user,
  password = 'pw',
): string {
  return must(
    inside(
      container,
      [
        'psql',
        '-h',
        '127.0.0.1',
        '-p',
        `${port}`,
        '-U',
        as,
        ...'-X -q -tA -v ON_ERROR_STOP=1'.split(' '),
      ],
      { input: text, env: { PGPASSWORD: password, PGDATABASE: on } },
    ),
  );
}

const OF_USERS = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`;
const who = (oid: string) =>
  `CASE WHEN ${oid} = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(${oid}) END`;
// 17 has one more privilege, which whoever has them all is given with them.
const acl = (given: string, kind: string, owner: string) =>
  `(SELECT string_agg(g, ' ' ORDER BY g) FROM (SELECT concat_ws('/', ${who('a.grantee')}, a.privilege_type, a.is_grantable, ${who('a.grantor')}) AS g FROM aclexplode(coalesce(${given}, acldefault('${kind}', ${owner}))) a WHERE a.privilege_type <> 'MAINTAIN') x)`;

/** Who may do what, and what there is, each as text that can be compared. */
const LOOKS: Record<string, string> = {
  roles: `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolinherit, rolconnlimit, extract(epoch FROM rolvaliduntil) FROM pg_roles WHERE rolname !~ '^pg_' ORDER BY 1`,
  members: `SELECT g.rolname, m.rolname, bool_or(a.admin_option) FROM pg_auth_members a JOIN pg_roles g ON g.oid = a.roleid JOIN pg_roles m ON m.oid = a.member WHERE m.rolname !~ '^pg_' GROUP BY 1, 2 ORDER BY 1, 2`,
  schemas: `SELECT n.nspname, pg_get_userbyid(n.nspowner), ${acl('n.nspacl', 'n', 'n.nspowner')} FROM pg_namespace n WHERE ${OF_USERS} ORDER BY 1`,
  relations: `SELECT n.nspname, c.relname, c.relkind, pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity, c.relispopulated, CASE WHEN c.relkind <> 'i' THEN ${acl('c.relacl', 'r', 'c.relowner')} END FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${OF_USERS} AND c.relkind <> 'S' ORDER BY 1, 2`,
  sequences: `SELECT n.nspname, c.relname, pg_get_userbyid(c.relowner), ${acl('c.relacl', 's', 'c.relowner')} FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${OF_USERS} AND c.relkind = 'S' ORDER BY 1, 2`,
  columns: `SELECT c.relname, t.attname, t.attacl FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE t.attacl IS NOT NULL AND ${OF_USERS} ORDER BY 1, 2`,
  policies: `SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check FROM pg_policies ORDER BY 1, 2, 3`,
  functions: `SELECT p.proname, pg_get_userbyid(p.proowner), p.prosecdef, ${acl('p.proacl', 'f', 'p.proowner')} FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${OF_USERS} ORDER BY 1, 2`,
  defaults: `SELECT pg_get_userbyid(d.defaclrole), d.defaclnamespace::regnamespace, d.defaclobjtype, ${acl('d.defaclacl', 'r', 'd.defaclrole')} FROM pg_default_acl d ORDER BY 1, 2, 3`,
  large: `SELECT count(*), string_agg(DISTINCT pg_get_userbyid(lomowner), ',') FROM pg_largeobject_metadata`,
  database: `SELECT pg_get_userbyid(d.datdba), ${acl('d.datacl', 'd', 'd.datdba')} FROM pg_database d WHERE d.datname = current_database()`,
  settings: `SELECT coalesce(r.rolname, '-'), s.setdatabase <> 0, unnest(s.setconfig) FROM pg_db_role_setting s LEFT JOIN pg_roles r ON r.oid = s.setrole WHERE s.setdatabase = 0 OR s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()) ORDER BY 1, 2, 3`,
  rows: `SELECT format('%I.%I', n.nspname, c.relname), (xpath('/row/h/text()', query_to_xml(format('SELECT count(*) || '':'' || coalesce(md5(string_agg(t::text, '','' ORDER BY t::text)), '''') AS h FROM %I.%I t', n.nspname, c.relname), false, true, '')))[1]::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${OF_USERS} AND (c.relkind = 'r' OR c.relkind = 'm' AND c.relispopulated) ORDER BY 1`,
};

export function lookAt(server: Server, on = server.database) {
  const said = sql(
    server,
    Object.entries(LOOKS)
      .map(([what, ask]) => `SELECT '== ${what}';\n${ask};`)
      .join('\n'),
    on,
  );
  return Object.fromEntries(
    said
      .split(/^== /m)
      .slice(1)
      .map((part) => {
        const [what, ...lines] = part.trim().split('\n');
        return [what, lines];
      }),
  ) as Record<string, string[]>;
}
