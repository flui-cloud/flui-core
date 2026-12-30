import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DumpFamily } from '../../backups/services/logical-dump.util';
import {
  dumpScript,
  lastBackupObjects,
  storeScript,
  whyNotStored,
} from './last-backup-job.core';

const GIB = 1024 ** 3;
const built = () =>
  lastBackupObjects({
    run: 'r1',
    namespace: 'flui-copy-1',
    family: DumpFamily.POSTGRES,
    image: 'postgres:17',
    from: {
      host: 'db-svc',
      port: 5432,
      user: 'shop',
      database: 'shop',
      password: 'pg-secret',
    },
    mostBytes: 5 * GIB,
    writer: { FLUI_REMOTE: 'flui:b/k', AWS_SECRET: 'storage-key' },
    imagePullSecrets: [],
    tolerations: [],
  }) as any;

it('gives the keys of the storage to the one that stores, and the password to the one that reads', () => {
  const { secret, job } = built();
  const { spec } = job.spec.template;
  const [reads] = spec.initContainers;
  const [stores] = spec.containers;
  const names = (of: any) => of.env.map((e: { name: string }) => e.name);
  expect(names(reads)).toEqual(expect.arrayContaining(['FLUI_DB_HOST']));
  expect(names(reads)).not.toEqual(expect.arrayContaining(['AWS_SECRET']));
  expect(names(stores)).toEqual(expect.arrayContaining(['AWS_SECRET']));
  expect(names(stores).join()).not.toContain('FLUI_DB_');
  expect(reads.envFrom ?? stores.envFrom).toBeUndefined();
  const mounted = (of: any) =>
    of.volumeMounts.flatMap(
      ({ name }: { name: string }) =>
        spec.volumes
          .find((v: { name: string }) => v.name === name)
          .secret?.items.map((i: { key: string }) => i.key) ?? [name],
    );
  expect(mounted(reads)).toEqual(['scratch', 'dump', 'password']);
  expect(mounted(stores)).toEqual(['scratch', 'store']);
  expect(JSON.stringify(job)).not.toMatch(/pg-secret|storage-key/);
  expect(Object.keys(secret.data).sort()).toEqual([
    'AWS_SECRET',
    'FLUI_REMOTE',
    'dump',
    'password',
    'store',
  ]);
});

it('has an end in time and in size, and may do nothing on its server', () => {
  const { job } = built();
  const { spec } = job.spec.template;
  expect(job.spec.activeDeadlineSeconds).toBeLessThanOrEqual(2 * 3600);
  expect(spec.activeDeadlineSeconds).toBeLessThan(
    job.spec.activeDeadlineSeconds,
  );
  expect(spec.volumes[0].emptyDir).toEqual({ sizeLimit: '6Gi' });
  expect(spec).toMatchObject({
    automountServiceAccountToken: false,
    shareProcessNamespace: false,
    securityContext: { runAsNonRoot: true },
  });
  for (const c of [...spec.initContainers, ...spec.containers]) {
    expect(c.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'] },
    });
    expect(c.resources.limits.memory).toBeDefined();
  }
});

it('never says in a script what a value is, nor speaks to the database where the keys are', () => {
  for (const family of [DumpFamily.POSTGRES, DumpFamily.MARIADB]) {
    expect(dumpScript(family)).not.toMatch(/rclone|FLUI_REMOTE/);
  }
  expect(storeScript()).not.toMatch(/psql|pg_dump|mariadb|FLUI_DB_/);
});

it('stores what recreates the roles beside the dump, only when there is any', () => {
  const stored = (made: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'store-'));
    const put = (name: string, text: string) =>
      writeFileSync(join(dir, name), text, { mode: 0o755 });
    put('dump', 'PGDMP');
    // That of a Mac puts spaces before it.
    put('wc', '#!/bin/sh\necho 5\n');
    put(
      'rclone',
      `#!/bin/sh\nif [ "$1" = size ]; then echo '{"bytes":5}'; else echo "$2 $3" >> ${dir}/kept; fi\n`,
    );
    const { status } = spawnSync(
      'sh',
      [
        '-c',
        `cd ${dir}; ${made}\n${storeScript().replaceAll('/scratch', dir)}`,
      ],
      {
        env: {
          PATH: `${dir}:/usr/bin:/bin`,
          FLUI_MOST_BYTES: '9',
          FLUI_REMOTE: 'dump-there',
          FLUI_REMOTE_DATABASE: 'roles-there',
        },
      },
    );
    const kept = readFileSync(join(dir, 'kept'), 'utf8');
    return { status, kept: kept.replaceAll(`${dir}/`, '') };
  };
  expect(stored('')).toEqual({ status: 0, kept: 'dump dump-there\n' });
  expect(stored('echo x > roles')).toEqual({
    status: 0,
    kept: 'dump dump-there\nroles roles-there\n',
  });
  expect(stored('ln -s /etc/passwd roles').status).toBe(4);
});

it('says that the reading was stopped, not that something did not start', () => {
  const ended = 'It did not start in time (PodInitializing).';
  expect(whyNotStored('', '', ended).reason).toBe(
    'The database could not be read. It was stopped before all of it was read.',
  );
});

it.each<[string, string, RegExp, boolean]>([
  ['FLUI_COPY_REFUSED=big', '', /more than Flui stores/, true],
  ['FLUI_COPY_REFUSED=scratch', '', /ran short of room/, false],
  ['FLUI_COPY_REFUSED=damaged', '', /did not give all/, false],
  ['FLUI_COPY_REFUSED=anything else <b>', '', /could not be read/, false],
  ['', 'FLUI_COPY_REFUSED=stored', /did not keep all/, false],
  ['FLUI_COPY_REFUSED=roles', '', /may not read who they are/, true],
  ['aborting because of server version mismatch', '', /newer than/, true],
  ['password authentication failed for user', '', /refused the password/, true],
  ['connection to server at "db" failed', '', /did not answer/, false],
  ['', 'AccessDenied', /did not take it/, false],
  ['', '', /could not be read\. It took too long\./, false],
])('says in its own words why it failed: %s %s', (dump, store, why, final) => {
  const said = whyNotStored(dump, store, 'It took too long.');
  expect(said.reason).toMatch(why);
  expect(!!said.final).toBe(final);
  expect(said.reason).not.toContain('<b>');
});

describe('the rules of the network reach a new pod a moment after it starts', () => {
  const REFUSED = {
    postgres: 'connection to server at "db" failed: Connection refused',
    mariadb: `Got error: 2002: "Can't connect to server on 'db' (115)"`,
  };
  const DENIED = {
    postgres: 'FATAL:  password authentication failed for user "shop"',
    mariadb: "Access denied for user 'shop'@'10.0.0.1'",
  };
  const GIVES = {
    psql: 'echo 1',
    pg_dump: 'echo dumped',
    'mariadb-dump': 'echo "-- Dump completed"',
    mariadb: 'printf "1\\t1\\n"',
  };
  const ASKS = ['pg_isready', 'mariadb-admin'];

  /** Every program that connects is refused this many times. */
  const run = (
    family: Pick<DumpFamily, 'name'>,
    refusals: number,
    password = 'right',
  ) => {
    const dir = mkdtempSync(join(tmpdir(), 'dump-'));
    const program = (name: string, body: string) =>
      writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`, {
        mode: 0o755,
      });
    const kind = family.name === 'postgres' ? 'postgres' : 'mariadb';
    writeFileSync(join(dir, 'refused'), REFUSED[kind]);
    writeFileSync(join(dir, 'denied'), DENIED[kind]);
    const connects = `echo x >> ${dir}/calls; if [ "$(wc -l < ${dir}/calls)" -le ${refusals} ]; then cat ${dir}/refused >&2; exit 2; fi`;
    for (const name of ASKS) program(name, connects);
    for (const [name, gives] of Object.entries(GIVES)) {
      const denied =
        password === 'right' ? '' : `cat ${dir}/denied >&2; exit 2`;
      program(name, [connects, denied, gives].join('\n'));
    }
    program('sleep', 'exec /bin/sleep 0.01');
    writeFileSync(join(dir, 'password'), password);
    writeFileSync(join(dir, 'calls'), '');
    const script = dumpScript(family)
      .replaceAll('/scratch', dir)
      .replaceAll('/flui/', `${dir}/`);
    const { status, stdout, stderr } = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:/usr/bin:/bin`,
        FLUI_DB_HOST: 'db',
        FLUI_DB_PORT: '1',
        FLUI_DB_USER: 'shop',
        FLUI_DB_NAME: 'shop',
        FLUI_MOST_BYTES: '1000000',
      },
    });
    const calls = readFileSync(join(dir, 'calls'), 'utf8').length / 2;
    return { status, said: `${stdout}\n${stderr}`, calls };
  };
  const families = [DumpFamily.POSTGRES, DumpFamily.MARIADB].map(
    (family) => [family.name, family] as const,
  );

  it.each(families)('%s is read once it lets the pod in', (_name, family) => {
    const { status, said } = run(family, 5);
    expect({ status, said }).toMatchObject({ status: 0 });
  });

  it.each(families)('%s that never answers is said to', (_name, family) => {
    const { status, said } = run(family, 1000);
    expect(status).not.toBe(0);
    expect(whyNotStored(said, '', '').reason).toBe(
      'The database did not answer.',
    );
  });

  it.each(families)(
    '%s that refuses the password is not asked again and again',
    (_name, family) => {
      const { status, said, calls } = run(family, 0, 'wrong');
      expect(status).not.toBe(0);
      expect(whyNotStored(said, '', '').final).toBe(true);
      expect(calls).toBeLessThan(5);
    },
  );
});
