jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { BackupOriginService } from './backup-origin.service';

const D = `sha256:${'a'.repeat(64)}`;
const E = `sha256:${'b'.repeat(64)}`;
const GI = 1024 ** 3;

interface Shape {
  name?: string;
  image?: string;
  imageID?: string;
  mounts?: Record<string, string>;
  env?: Array<{ name: string; value: string }>;
  labels?: Record<string, string>;
  phase?: string;
  deleted?: boolean;
}

const pod = ({
  name = 'shop-db',
  image = 'ghcr.io/flui-cloud/flui-postgres:17',
  imageID = `ghcr.io/flui-cloud/flui-postgres@${D}`,
  mounts = { '/var/lib/postgresql/data': 'data-shop-db-0' },
  env = [],
  labels = {},
  phase = 'Running',
  deleted = false,
}: Shape = {}) => ({
  metadata: { labels, ...(deleted ? { deletionTimestamp: 'now' } : {}) },
  spec: {
    containers: [
      { name: 'helper', image: 'busybox:1' },
      {
        name,
        image,
        env,
        volumeMounts: Object.keys(mounts).map((mountPath, i) => ({
          name: `v${i}`,
          mountPath,
        })),
      },
    ],
    volumes: Object.values(mounts).map((claimName, i) => ({
      name: `v${i}`,
      persistentVolumeClaim: { claimName },
    })),
  },
  status: {
    phase,
    containerStatuses: [
      { name: 'helper', imageID: `docker.io/library/busybox@${E}` },
      { name, imageID },
    ],
  },
});

function read(
  pods: unknown[] | Promise<unknown[]>,
  sizes: Record<string, unknown> = {
    'data-shop-db-0': { status: { capacity: { storage: '10Gi' } } },
  },
  execInPod: (...args: any[]) => Promise<string> = async () => '',
) {
  const service = new BackupOriginService(
    {
      findOne: async () => ({
        id: 'app-1',
        slug: 'shop-db',
        clusterId: 'c1',
        k8sNamespace: 'ns',
      }),
    } as never,
    { findOne: async () => ({ kubeconfigEncrypted: 'kc' }) } as never,
    { decrypt: (v: string) => v } as never,
    {
      listPodsByLabel: async () => pods,
      execInPod,
      getResource: async (_kc: string, _kind: string, name: string) => {
        if (sizes[name] instanceof Error) throw sizes[name];
        return sizes[name] ?? null;
      },
    } as never,
  );
  return service.read('app-1');
}

describe('where the data of a backup was', () => {
  it('is the image that runs, by its digest, and the size of its volume', async () => {
    expect(await read([pod()])).toEqual({
      image: `ghcr.io/flui-cloud/flui-postgres@${D}`,
      volumeBytes: 10 * GI,
    });
  });

  it.each([
    [
      'as an older server spells it',
      { imageID: `docker-pullable://ghcr.io/flui-cloud/flui-postgres@${D}` },
      `ghcr.io/flui-cloud/flui-postgres@${D}`,
    ],
    [
      'a vendor image',
      {
        image: 'mariadb:11.4',
        imageID: `docker.io/library/mariadb@${D}`,
      },
      `docker.io/library/mariadb@${D}`,
    ],
    [
      'one of the registry of Flui, still under its address',
      {
        image: 'registry.example.test:5000/apps/x:7',
        imageID: `registry.example.test:5000/apps/x@${D}`,
      },
      `registry.example.test:5000/apps/x@${D}`,
    ],
    [
      'one loaded on the server by hand, but asked for by digest',
      { image: `pgvector/pgvector:pg17@${E}`, imageID: D },
      `pgvector/pgvector@${E}`,
    ],
    [
      'one the server reports under another of its names',
      { image: 'mirror.example.test/db:1', imageID: `quay.io/acme/db@${D}` },
      `quay.io/acme/db@${D}`,
    ],
  ])('reads %s', async (_what, shape, image) => {
    expect((await read([pod(shape)])).image).toBe(image);
  });

  it.each([
    ['only the identifier of its configuration', D],
    ['an address with a password', `https://u:secret@r.test/db@${D}`],
    ['an address with a user', `u:123@r.test/db@${D}`],
    ['nothing', ''],
  ])('leaves out an image known by %s', async (_what, imageID) => {
    expect(await read([pod({ image: 'db:1', imageID })])).toEqual({
      volumeBytes: 10 * GI,
    });
  });

  it('takes the one that writes of a highly available database', async () => {
    const copy = (role: string, claim: string, digest: string) =>
      pod({
        name: 'postgres',
        imageID: `ghcr.io/flui-cloud/flui-postgres@${digest}`,
        mounts: { '/var/lib/postgresql/data': claim },
        labels: { 'cnpg.io/instanceRole': role },
      });
    expect(
      await read([copy('replica', 'db-1', E), copy('primary', 'db-2', D)], {
        'db-2': { status: { capacity: { storage: '20Gi' } } },
      }),
    ).toEqual({
      image: `ghcr.io/flui-cloud/flui-postgres@${D}`,
      volumeBytes: 20 * GI,
    });
  });

  it.each([
    ['where the image keeps it', [], '/var/lib/mysql'],
    [
      'where it is told to',
      [{ name: 'PGDATA', value: '/data/pg/17' }],
      '/data/pg',
    ],
  ])('sizes the volume with the data: %s', async (_what, env, path) => {
    const origin = await read(
      [pod({ env, mounts: { '/backup': 'other', [path]: 'mine' } })],
      {
        other: { status: { capacity: { storage: '99Gi' } } },
        mine: { spec: { resources: { requests: { storage: '5Gi' } } } },
      },
    );
    expect(origin.volumeBytes).toBe(5 * GI);
  });

  it.each([
    ['PostgreSQL', '/var/lib/postgresql/data', []],
    ['MariaDB', '/var/lib/mysql', []],
    [
      'one told where',
      '/data/pg',
      [{ name: 'PGDATA', value: '/data/pg/17' }],
      '/data/pg/17',
    ],
  ])(
    'says what the files took: %s',
    async (_what, path, env, folder = path) => {
      const exec = jest.fn(async () => '2048\n');
      const origin = await read(
        [pod({ env, mounts: { [path]: 'data-shop-db-0' } })],
        undefined,
        exec,
      );
      expect(origin).toMatchObject({
        usedBytes: 2 * 1024 ** 2,
        volumeBytes: 10 * GI,
      });
      const [, namespace, selector, container, command] = exec.mock
        .calls[0] as unknown as string[];
      expect([namespace, selector, container]).toEqual([
        'ns',
        'flui-app-id=app-1',
        'shop-db',
      ]);
      expect(command.at(-1)).toBe(folder);
    },
  );

  it('keeps the rest when the files could not be measured', async () => {
    const rest = {
      image: `ghcr.io/flui-cloud/flui-postgres@${D}`,
      volumeBytes: 10 * GI,
    };
    const silent = async () => {
      throw new Error('no answer');
    };
    expect(await read([pod()], undefined, silent)).toEqual(rest);
    expect(await read([pod()], undefined, async () => 'du: x')).toEqual(rest);
  });

  it('has no size when nothing says which volume, or how large', async () => {
    const image = `ghcr.io/flui-cloud/flui-postgres@${D}`;
    expect(await read([pod({ mounts: { '/a': 'x', '/b': 'y' } })])).toEqual({
      image,
    });
    expect(await read([pod()], {})).toEqual({ image });
    expect(
      await read([pod()], { 'data-shop-db-0': new Error('no answer') }),
    ).toEqual({ image });
  });

  it('is not there when nothing of it could be read', async () => {
    expect(await read([])).toBeUndefined();
    expect(
      await read([pod({ phase: 'Pending' }), pod({ deleted: true })]),
    ).toBeUndefined();
    expect(await read(Promise.reject(new Error('no answer')))).toBeUndefined();
  });

  it('is not waited for when the cluster does not answer', async () => {
    jest.useFakeTimers();
    const reading = read(new Promise<unknown[]>(() => undefined));
    await jest.advanceTimersByTimeAsync(5_000);
    expect(await reading).toBeUndefined();
    jest.useRealTimers();
  });
});
