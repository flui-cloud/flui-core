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
