jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));
jest.mock('jose', () => ({}));

import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { familyOf } from '../step-scripts.core';
import { wireRestoredData } from '../../testing/wire-copies';
import {
  baseFiles,
  dumpEnv,
  dumpFiles,
  layDown,
  whyNotRestored,
} from './restored-scripts.core';
import { restoredObjects } from './restored-job.core';

const KEYS = { FLUI_KEY: 'storage-key', FLUI_CIPHER: 'cipher-key' };
const SEVERAL_SERVERS = 'ghcr.io/cloudnative-pg/postgresql:17';
const TAKEN = new Date('2026-12-20T10:00:00Z');

interface Given {
  state?: Record<string, unknown>;
  engine?: Record<string, unknown>;
  artifact?: Record<string, unknown>;
  allowed?: boolean;
  image?: string;
  /** Kilobytes the original has on its volume; not running without. */
  used?: number;
  origin?: Record<string, unknown>;
  secretGone?: boolean;
  since?: Date;
  /** What it runs now is not the image it was installed with. */
  databaseHa?: Record<string, unknown>;
  sourceConfig?: Record<string, unknown>;
  /** On another cluster, with what the database of the copy runs. */
  away?: { image: string };
}

const AWAY = 'flui-copy-0123456789';

function build(given: Given = {}) {
  const done: string[] = [];
  const objects: Array<Record<string, any>> = [];
  const artifact = {
    id: 'art-1',
    engine: 'postgres-dump',
    engineRef: '20261220-100000',
    engineClass: 'database',
    engineVersion: '17.6',
    createdAt: TAKEN,
    manifestSummary: {
      applicationId: 'db',
      identities: { user: 'shop', database: 'shop' },
      contents: { database: 'shop', tables: 3, bytes: 1000 },
      ...(given.origin ? { origin: given.origin } : {}),
    },
    locations: [
      { role: 'primary', destinationId: 'dest-1', state: 'available' },
    ],
    ...given.artifact,
  };
  const keep = (what: string) => async (_k: string, object: any) => {
    const o = typeof object === 'string' ? JSON.parse(object) : object;
    objects.push(o);
    done.push(`${what} ${o.kind} ${o.metadata.namespace}`);
  };
  let labels: Record<string, string> = {};
  const k8s = {
    getResource: jest.fn(async (_k: string, kind: string) =>
      kind === 'Secret' && given.secretGone
        ? null
        : kind === 'Namespace'
          ? { metadata: { labels } }
          : { metadata: { uid: 'job-uid' }, type: 'pull', data: { k: 'v' } },
    ),
    listResourcesByLabel: jest.fn(async (_k: string, kind: string) =>
      given.used === undefined || kind !== 'Pod'
        ? []
        : [
            {
              metadata: { labels: { 'cnpg.io/instanceRole': 'primary' } },
              status: { phase: 'Running', podIP: '10.0.0.1' },
              spec: {
                containers: [
                  given.databaseHa
                    ? { name: 'postgres', image: SEVERAL_SERVERS }
                    : {
                        name: 'db-aaaaaa',
                        image: given.away?.image ?? 'postgres:17',
                      },
                ],
                imagePullSecrets: given.away ? [{ name: 'registry' }] : [],
                tolerations: [{ key: 'dedicated' }],
              },
            },
          ],
    ),
    readObject: jest.fn().mockResolvedValue(null),
    ensureNamespaceExists: jest.fn(async (_k, name: string, given) => {
      labels = given;
      done.push(`space ${name}`);
    }),
    execInPod: jest.fn(async () => `${given.used}`),
    applyManifest: jest.fn(keep('apply')),
    createObject: jest.fn(keep('create')),
    deleteResource: jest.fn(async (_k, kind, _n, space) => {
      done.push(`delete ${kind} ${space}`);
    }),
    listPodsByLabel: jest.fn().mockResolvedValue([]),
    getPodLogs: jest.fn().mockResolvedValue(''),
  };
  const jobs = {
    stateOf: jest.fn().mockResolvedValue(given.state ?? { is: 'missing' }),
    forgetFiles: jest.fn(async (_k, space) => {
      done.push(`delete Secret ${space}`);
    }),
  };
  const person = {
    assertMayCopy: jest.fn(async () => {
      if (given.allowed === false) throw new ForbiddenException('No.');
    }),
  };
  const engine = {
    pointInTime: false,
    dumpReader: jest.fn().mockResolvedValue(KEYS),
    buildRestoreEnv: jest.fn().mockReturnValue(KEYS),
    info: jest.fn().mockRejectedValue(new Error('not running')),
    ...given.engine,
  };
  const service = wireRestoredData(
    k8s as never,
    jobs as never,
    person as never,
    {
      findArtifact: async () => artifact,
      listDbArtifactsForApp: async () => [artifact],
    } as never,
    { findById: async () => ({ id: 'dest-1' }) } as never,
    { forEngine: () => engine } as never,
    { find: async () => ({ host: 's3.example.com', port: 443 }) } as never,
  );
  const source = {
    id: 'db',
    slug: 'db-aaaaaa',
    k8sNamespace: 'p-shop',
    imageRef: given.image ?? 'docker.io/library/postgres:17',
    labels: { 'flui.cloud/db-engine': 'postgres' },
    env: [
      { name: 'POSTGRES_DB', value: 'shop' },
      { name: 'POSTGRES_PASSWORD', value: 'original-password', secret: true },
    ],
    volumes: [{ name: 'data', size: '5Gi' }],
    databaseHa: given.databaseHa,
    sourceConfig: given.sourceConfig,
  };
  const assertCurrent = jest.fn(async () => {
    done.push('current');
  });
  const ask = {
    kubeconfig: 'kc',
    run: {
      id: 'run1',
      since: (given.since ?? new Date()).toISOString(),
      ...(given.away ? { place: AWAY } : {}),
    },
    chosen: {
      artifactId: 'art-1',
      destinationId: 'dest-1',
      takenAt: TAKEN.toISOString(),
    },
    source,
    asked: { by: 'u1' },
    to: {
      projectId: 'p1',
      clusterId: 'c1',
      namespace: 'i-one',
      app: {
        id: 'copy',
        name: 'postgres',
        imageRef: given.away?.image,
        labels: { 'flui.cloud/db-engine': 'postgres' },
      },
      into: {
        host: 'postgres-svc.i-one.svc.cluster.local',
        port: 5432,
        user: 'shop',
        database: 'shop',
        password: 'copy-password',
      },
      mostBytes: 1024 ** 3,
    },
    assertCurrent,
  };
  return {
    service,
    k8s,
    ask: ask as never,
    source: source as never,
    whose: {
      asked: { by: 'u1', keyId: 'k1' },
      to: { projectId: 'p1', clusterId: 'c1' },
    },
    person,
    done,
    objects,
    engine,
  };
}

describe('bringing a backup into a temporary instance', () => {
  it('works next to the original, with the way in open for that job alone', async () => {
    const { service, ask, done, objects } = build();
    expect(await service.bring(ask)).toBe('going');
    expect(done).toEqual([
      'current',
      'apply NetworkPolicy i-one',
      'create Job p-shop',
      'apply Secret p-shop',
    ]);
    const [policy, job] = objects;
    expect(policy.spec.podSelector.matchLabels).toEqual({
      'flui-app-id': 'copy',
    });
    expect(policy.spec.ingress[0].from[0].podSelector.matchLabels).toEqual(
      job.spec.template.metadata.labels['flui.cloud/instance-data']
        ? { 'flui.cloud/instance-data': 'run1' }
        : {},
    );
  });

  describe('on another cluster', () => {
    const OWN = 'registry.example.com/acme/postgres';
    const RAN = `${OWN}@sha256:${'a'.repeat(64)}`;
    const base = {
      engine: { dumpReader: undefined, pointInTime: true },
      used: 1024,
    };
    const artifact = (image: string, volumeBytes?: number) => ({
      engine: 'postgres',
      manifestSummary: { applicationId: 'db', origin: { image, volumeBytes } },
    });

    it('closes a space of its own before anything is in it', async () => {
      const { service, ask, done, objects } = build({
        away: { image: 'postgres:17' },
        used: 1,
      });
      await service.bring(ask);
      expect(done).toEqual([
        'current',
        `space ${AWAY}`,
        `apply NetworkPolicy ${AWAY}`,
        `apply Secret ${AWAY}`,
        'current',
        'apply NetworkPolicy i-one',
        `create Job ${AWAY}`,
        `apply Secret ${AWAY}`,
      ]);
      const [, access, wayIn, job] = objects;
      expect(access).toMatchObject({
        metadata: { name: 'registry' },
        type: 'pull',
        data: { k: 'v' },
      });
      expect(wayIn.spec.ingress[0].from[0].namespaceSelector).toEqual({
        matchLabels: { 'kubernetes.io/metadata.name': AWAY },
      });
      expect(job.spec.template.spec).toMatchObject({
        imagePullSecrets: [{ name: 'registry' }],
        tolerations: [{ key: 'dedicated' }],
      });
    });

    it.each([
      ['the one its server ran, when the copy can download it', RAN, RAN],
      [
        'that of the copy, when it is of another repository',
        `other.example.com/postgres@sha256:${'b'.repeat(64)}`,
        `${OWN}:17`,
      ],
      [
        'that of the copy, when it was not written down',
        undefined,
        `${OWN}:17`,
      ],
    ])('opens it with %s', async (_what, ran, opens) => {
      const { service, ask, objects } = build({
        ...base,
        away: { image: `${OWN}:17` },
        artifact: artifact(ran),
      });
      await service.bring(ask);
      const { spec } = objects.find((o) => o.kind === 'Job').spec.template;
      expect(spec.containers[0].image).toBe(opens);
      expect(spec.initContainers[0].image).toBe(opens);
    });

    it.each([
      ['the volume it was taken from', 2 * 1024 ** 3, '3Gi'],
      ['the volume the original has', undefined, '6Gi'],
    ])(
      'keeps room for %s, and never measures the copy',
      async (_what, was, room) => {
        const { service, ask, objects } = build({
          ...base,
          away: { image: 'postgres:17' },
          artifact: artifact(undefined, was),
        });
        await service.bring(ask);
        const { spec } = objects.find((o) => o.kind === 'Job').spec.template;
        expect(spec.containers[0].resources.requests['ephemeral-storage']).toBe(
          room,
        );
      },
    );
  });

  it('keeps every key in the secret that goes with it, and the password of the original nowhere', async () => {
    for (const engine of [{}, { dumpReader: undefined, pointInTime: true }]) {
      const { service, ask, objects } = build({ engine });
      await service.bring(ask);
      const [, job, secret] = objects;
      expect(Object.keys(secret.data)).toEqual(
        expect.arrayContaining(Object.keys(KEYS)),
      );
      const { containers, initContainers } = job.spec.template.spec;
      for (const { volumeMounts } of [...containers, ...initContainers]) {
        const paths = volumeMounts.map((m: any) => m.mountPath);
        expect(new Set(paths).size).toBe(paths.length);
      }
      const text = JSON.stringify(job);
      for (const secretValue of [...Object.values(KEYS), 'copy-password']) {
        expect(text).not.toContain(secretValue);
      }
      expect(JSON.stringify(objects)).not.toContain('original-password');
      // The scripts cannot read the keys as files either.
      const { items } = job.spec.template.spec.volumes.at(-1).secret;
      expect(items.map((i: { key: string }) => i.key)).not.toContain(
        'FLUI_KEY',
      );
    }
  });

  it.each<[string, string, Record<string, unknown>]>([
    ['files', 'active', { dumpReader: undefined, pointInTime: true }],
    ['a dump', 'active', {}],
    ['files, while it moves', 'copying', { dumpReader: undefined }],
  ])(
    'opens the backup of a highly available original with the image it was installed with: %s',
    async (_what, state, engine) => {
      const image = 'ghcr.io/flui-cloud/flui-postgres:17';
      const { service, ask, objects } = build({
        image,
        used: 1024 ** 2,
        engine,
        artifact: engine.pointInTime ? { engine: 'postgres-ha' } : {},
        databaseHa: { engine: 'cnpg', cluster: 'db-aaaaaa-ha', state },
      });
      await service.bring(ask);
      const { spec } = objects.find((o) => o.kind === 'Job').spec.template;
      expect(spec.containers[0].image).toBe(image);
      expect(JSON.stringify(spec)).not.toContain(SEVERAL_SERVERS);
    },
  );

  it('opens it with the image the original was asked for with, when no other is written down', async () => {
    const imageRef = 'ghcr.io/flui-cloud/flui-postgres:17';
    const databaseHa = { engine: 'cnpg', cluster: 'x', state: 'active' };
    const { service, ask, objects } = build({
      image: '',
      databaseHa,
      sourceConfig: { type: 'docker_image', imageRef },
    });
    await service.bring(ask);
    const { spec } = objects.find((o) => o.kind === 'Job').spec.template;
    expect(spec.containers[0].image).toBe(imageRef);

    const none = build({ image: '', databaseHa });
    await expect(none.service.bring(none.ask)).rejects.toThrow(
      /does not know which image/,
    );
    expect(none.done).toEqual([]);
  });

  it('takes what the servers of a highly available original sign in with out of the copy', async () => {
    const script = async (databaseHa?: Record<string, unknown>) => {
      const { service, ask, objects } = build({ databaseHa });
      await service.bring(ask);
      const secret = objects.find((o) => o.kind === 'Secret');
      const copy = secret.data?.copy
        ? Buffer.from(secret.data.copy, 'base64').toString()
        : secret.stringData.copy;
      return String(copy);
    };
    const said = await script({
      engine: 'cnpg',
      cluster: 'x',
      state: 'active',
    });
    const gone = said.indexOf(
      "'streaming_replica', 'flui_ha_repl', 'postgres'",
    );
    expect(gone).toBeGreaterThan(said.lastIndexOf('pg_restore'));
    expect(await script()).not.toContain("'postgres'");
  });

  it('starts nothing for somebody who may not copy the data of the original', async () => {
    const { service, ask, done } = build({ allowed: false });
    await expect(service.bring(ask)).rejects.toThrow(ForbiddenException);
    expect(done).toEqual([]);
  });

  it('gives the keys an end of their own: they go with the job, whoever is left', async () => {
    const { service, ask, objects } = build();
    await service.bring(ask);
    const secret = objects.find((o) => o.kind === 'Secret');
    expect(secret.metadata.ownerReferences).toEqual([
      {
        apiVersion: 'batch/v1',
        kind: 'Job',
        name: secret.metadata.name,
        uid: 'job-uid',
      },
    ]);
  });

  it('brings the keys to a job that was made just before Flui stopped', async () => {
    const { service, ask, done } = build({
      state: { is: 'going', log: '' },
      secretGone: true,
    });
    expect(await service.bring(ask)).toBe('going');
    expect(done).toEqual(['current', 'apply Secret p-shop']);
  });

  it('does not hand the keys over again once whoever asked may not have the data', async () => {
    const { service, ask, done } = build({
      state: { is: 'going', log: '' },
      secretGone: true,
      allowed: false,
    });
    await expect(service.bring(ask)).rejects.toThrow(ForbiddenException);
    expect(done).toEqual([]);
  });

  it('writes nothing for a worker that was overtaken', async () => {
    const { service, ask, done } = build();
    const late = {
      ...(ask as object),
      assertCurrent: async () => {
        throw new Error('overtaken');
      },
    };
    await expect(service.bring(late as never)).rejects.toThrow('overtaken');
    expect(done).toEqual([]);
  });

  it('does not start again by itself once nothing says any more how it ended', async () => {
    const { service, ask, done } = build({
      since: new Date(Date.now() - 24 * 3600_000),
    });
    await expect(service.bring(ask)).rejects.toThrow(/ask for it again/);
    expect(done).toEqual([]);
  });

  const GIB = 1024 ** 3;
  it.each<[string, Given, number, number?]>([
    ['what the original takes now', { used: 6 * 1024 ** 2 }, 7],
    ['its whole volume when it does not run', {}, 6],
    [
      'what it took when the backup was taken, however large its volume',
      { origin: { usedBytes: 2 * GIB, volumeBytes: 1000 * GIB } },
      3,
    ],
    [
      'more than any container may take, of a large one',
      { origin: { usedBytes: 40 * GIB, volumeBytes: 50 * GIB } },
      41,
    ],
    [
      'nothing a server must set aside for a volume nobody measured',
      { origin: { volumeBytes: 1000 * GIB } },
      1001,
      8,
    ],
  ])(
    'says how much room the files of a backup need: %s',
    async (_what, given, gib, asked = gib) => {
      const { service, ask, objects } = build({
        engine: { dumpReader: undefined, pointInTime: true },
        ...given,
      });
      await service.bring(ask);
      const { spec } = objects.find((o) => o.kind === 'Job').spec.template;
      const [before] = spec.initContainers;
      expect(before.env).toContainEqual({
        name: 'FLUI_SCRATCH_KB',
        value: String(gib * 1024 ** 2),
      });
      const { requests, limits } = spec.containers[0].resources;
      expect(requests['ephemeral-storage']).toBe(`${asked}Gi`);
      // A space gives 8 GB to one that does not say, and refuses it if it asks for more.
      expect(limits['ephemeral-storage']).toBe(
        spec.volumes[0].emptyDir.sizeLimit,
      );
      expect(Number.parseInt(limits['ephemeral-storage'])).toBeGreaterThan(gib);
    },
  );

  it('only looks at one that is going, whoever started it', async () => {
    const { service, ask, done } = build({ state: { is: 'going', log: '' } });
    expect(await service.bring(ask)).toBe('going');
    expect(done).toEqual([]);
  });

  it('takes the keys and the way in away when it is over, and says so again if asked', async () => {
    const { service, ask, done } = build({
      state: {
        is: 'done',
        log: '',
        raw: 'FLUI_COPY_NO_PASSWORD="app"\nFLUI_COPY_DONE=yes',
      },
    });
    const told = expect.stringContaining('set one for "app"');
    expect(await service.bring(ask)).toEqual({ told, later: false });
    expect(await service.bring(ask)).toEqual({ told, later: false });
    expect(done.slice(0, 2)).toEqual([
      'delete Secret p-shop',
      'delete NetworkPolicy i-one',
    ]);
    expect(done).not.toContain('create Job p-shop');
  });

  it('is not kept when it ended without its last word, or nobody could read it', async () => {
    for (const raw of ['', 'FLUI_COPY_DONE=***']) {
      const { service, ask, done } = build({
        state: { is: 'done', log: '', raw },
      });
      await expect(service.bring(ask)).rejects.toThrow('was not kept');
      expect(done.slice(0, 2)).toEqual([
        'delete Secret p-shop',
        'delete NetworkPolicy i-one',
      ]);
    }
  });

  it('takes them away when it failed, and does not start again by itself', async () => {
    const { service, ask, done } = build({
      state: {
        is: 'failed',
        reason: 'It ended with code 4.',
        log: 'FLUI_COPY_REFUSED=damaged',
      },
    });
    await expect(service.bring(ask)).rejects.toThrow(/damaged or incomplete/);
    expect(done).toEqual([
      'delete Secret p-shop',
      'delete NetworkPolicy i-one',
    ]);
  });

  it('asks whoever read the storage why it was not read whole', async () => {
    const { service, ask, k8s } = build({
      state: {
        is: 'failed',
        reason: 'It ended with code 4.',
        log: 'FLUI_COPY_REFUSED=unread',
      },
    });
    k8s.listPodsByLabel.mockResolvedValue([{ metadata: { name: 'p1' } }]);
    k8s.getPodLogs.mockImplementation(async (...given: unknown[]) =>
      given[3] === 'fetch' ? 'object not found' : '',
    );
    await expect(service.bring(ask)).rejects.toThrow(/no longer in its/);
  });

  it('leaves nothing when it is given up', async () => {
    const { service, ask, done } = build();
    expect(await service.forget(ask)).toBe(true);
    expect(done).toEqual([
      'delete Job p-shop',
      'delete Secret p-shop',
      'delete NetworkPolicy i-one',
    ]);
  });
});

describe('which backup a temporary instance starts from', () => {
  it('is the last one, or the last before a moment', async () => {
    const { service, source, whose } = build({
      engine: {
        pointInTime: true,
        info: async () => ({ newestRecoverable: '2026-12-20T13:00:00.000Z' }),
      },
    });
    expect(await service.choose(source, {}, whose)).toEqual({
      artifactId: 'art-1',
      destinationId: 'dest-1',
      takenAt: TAKEN.toISOString(),
    });
    const at = new Date('2026-12-20T12:00:00Z');
    expect((await service.choose(source, { at }, whose)).at).toBe(
      at.toISOString(),
    );
  });

  it('is not looked for by somebody who may not copy the data of the original', async () => {
    const info = jest.fn();
    const { service, source, whose, person } = build({
      allowed: false,
      engine: { info },
    });
    await expect(service.choose(source, {}, whose)).rejects.toThrow(
      ForbiddenException,
    );
    expect(person.assertMayCopy).toHaveBeenCalledWith(
      whose.asked,
      [source],
      whose.to,
    );
    expect(info).not.toHaveBeenCalled();
  });

  it('is not one that stops short of the moment, when the original can tell', async () => {
    const { service, source, whose } = build({
      engine: {
        pointInTime: true,
        info: async () => ({ newestRecoverable: '2026-12-20T12:00:00.000Z' }),
      },
    });
    const at = (time: string) => ({ at: new Date(`2026-12-20T${time}Z`) });
    await expect(service.choose(source, at('12:00:01'), whose)).rejects.toThrow(
      /Nothing was saved after/,
    );
    expect(
      (await service.choose(source, at('11:59:59'), whose)).at,
    ).toBeDefined();
  });

  describe('and the original does not say how far it goes', () => {
    const NOON = '2026-12-20T12:00:00.000Z';
    const known = {
      manifestSummary: {
        applicationId: 'db',
        newestRecoverable: NOON,
      },
    };
    const at = (time: string) => ({ at: new Date(`2026-12-20T${time}Z`) });
    const replays = { pointInTime: true };

    it('is refused past what its backup knows, where nothing else would say it', async () => {
      const { service, source, whose } = build({
        engine: replays,
        artifact: known,
      });
      expect(
        (await service.choose(source, at('11:59:59'), whose)).at,
      ).toBeDefined();
      await expect(
        service.choose(source, at('12:00:01'), whose),
      ).rejects.toThrow(/cannot tell/);
    });

    it('is taken where the server itself stops short of it, and says so', async () => {
      const { service, source, whose } = build({
        engine: { ...replays, endedBeforeTarget: jest.fn() },
        artifact: known,
      });
      expect(
        (await service.choose(source, at('12:00:01'), whose)).at,
      ).toBeDefined();
    });

    it('is refused when nothing after the copy was ever saved', async () => {
      const { service, source, whose } = build({
        engine: { ...replays, info: async () => ({ newestRecoverable: null }) },
      });
      await expect(
        service.choose(source, at('12:00:00'), whose),
      ).rejects.toThrow(/Nothing was saved after/);
    });
  });

  it.each<[string, Given, { at?: Date; artifactId?: string }, RegExp]>([
    [
      'one of another database',
      { artifact: { manifestSummary: { applicationId: 'other' } } },
      { artifactId: 'art-1' },
      /no such backup of this database/,
    ],
    [
      'a moment before the first one',
      {},
      { at: new Date('2026-12-01T00:00:00Z') },
      /no backup of this database from before/,
    ],
    ['a moment to come', {}, { at: new Date('2100-01-01') }, /still to come/],
    [
      'a moment between two dumps',
      {},
      { at: new Date('2026-12-20T12:00:00Z') },
      /scheduled dumps/,
    ],
    [
      'one that expired',
      { artifact: { locations: [{ destinationId: 'd', state: 'expired' }] } },
      { artifactId: 'art-1' },
      /no longer in its storage/,
    ],
    [
      'the last one when none can be read any more',
      { artifact: { locations: [{ destinationId: 'd', state: 'expired' }] } },
      {},
      /no backup of this database that can still be read/,
    ],
    [
      'one of another kind of database',
      { artifact: { engine: 'mariadb-dump' } },
      {},
      /another kind of database/,
    ],
    [
      'one of the PostgreSQL behind FerretDB',
      { image: 'ghcr.io/flui-cloud/postgres-documentdb:17' },
      {},
      /FerretDB/,
    ],
  ])('is not %s', async (_what, given, wanted, words) => {
    const { service, source, whose } = build(given);
    await expect(service.choose(source, wanted, whose)).rejects.toThrow(words);
  });
});

/** What a container is given to run, of what its job says. */
const atTheServer = (command: string[]): string =>
  command.at(-1).replaceAll('$$', () => '$');

describe('the scripts', () => {
  const job = {
    id: 'run1',
    into: { host: 'h', port: 1, user: 'u', database: 'd', password: 'p' },
    mostBytes: 1,
  };
  const held = {
    user: 'u',
    declared: 'd',
    database: 'd',
    bytes: 1,
    major: '17',
    hasDescription: true,
  };
  const families = (['postgres', 'mariadb'] as const).map((e) => [
    e,
    familyOf(e),
  ]);

  it.each(families)('of %s are valid shell', (_engine, family) => {
    for (const files of [
      dumpFiles(family as never, job, held),
      dumpFiles(family as never, job, { ...held, database: 'own' }),
      baseFiles(family as never, job),
    ]) {
      for (const [name, text] of Object.entries(files)) {
        if (name.startsWith('to.')) continue;
        const { status, stderr } = spawnSync('bash', ['-n'], {
          input: text as string,
          encoding: 'utf8',
        });
        expect({ name, status, stderr }).toEqual({
          name,
          status: 0,
          stderr: '',
        });
      }
    }
  });

  it.each(families)(
    'of %s say nothing of a size that was not written down, and look at what comes in instead',
    (_engine, family) => {
      const facts = { user: 'u', declared: 'd', database: 'd', major: '17' };
      const sizeIn = (bytes: number | null) =>
        dumpEnv(job, { ...facts, bytes }).FLUI_BYTES;
      expect([sizeIn(null), sizeIn(0), sizeIn(12.4)]).toEqual(['', '0', '12']);
      const { copy } = dumpFiles(family as never, job, held);
      const at = (words: string) => copy.indexOf(words);
      expect(at('refuse unmeasured')).toBeGreaterThan(0);
      expect(at('grown &')).toBeLessThan(at('LOADER"; exec '));
      expect(copy.lastIndexOf('is_full')).toBeGreaterThan(at('LOADER"; exec '));
      expect(whyNotRestored('', 'FLUI_COPY_REFUSED=unmeasured', '')).toMatch(
        /does not say how much it holds/,
      );
    },
  );

  it('open a PostgreSQL that follows nobody', () => {
    const { here } = baseFiles(familyOf('postgres'), job);
    expect(here).toContain('-c max_logical_replication_workers=0');
  });

  describe('where the files are laid down', () => {
    /** A disk of 100 GB, with this many kilobytes left at each look. */
    const run = (free: number[], needs: number, command = 'echo laid') => {
      const { spec } = (
        restoredObjects({
          run: 'run1',
          namespace: 'shop',
          image: 'postgres:17',
          before: { image: 'postgres:17', command: layDown(command) },
          files: {},
          env: {},
          reader: {},
          scratch: { asks: 1, most: 1 },
          imagePullSecrets: [],
          tolerations: [],
        }).job as any
      ).spec.template;
      const script = atTheServer(spec.initContainers[0].command);
      const looks = join(mkdtempSync(join(tmpdir(), 'disk-')), 'looks');
      const df = `df() { echo x >> ${looks}; set -- ${free.join(' ')}; n=$(wc -l < ${looks}); [ "$n" -gt $# ] && n=$#; shift $((n - 1)); echo x; echo "/dev/x 104857600 1 $1 1% /"; }`;
      return spawnSync('bash', ['-c', `${df}\n${script}`], {
        encoding: 'utf8',
        env: { ...process.env, FLUI_SCRATCH_KB: `${needs}` },
      });
    };
    const GB = 1024 ** 2;

    it('nothing is read when the server would be left with too little', () => {
      const { status, stdout } = run([15 * GB], 6 * GB);
      expect(status).toBe(4);
      expect(stdout).toBe(`FLUI_COPY_REFUSED=disk ${6 * GB} ${5 * GB}\n`);
    });

    it('it goes on when there is enough', () => {
      const { status, stdout } = run([30 * GB], 6 * GB);
      expect({ status, stdout }).toEqual({ status: 0, stdout: 'laid\n' });
    });

    it('it stops while it works, before the disk is full', () => {
      const { status, stdout } = run([50 * GB, 50 * GB, GB], GB, 'sleep 5');
      expect(status).toBe(4);
      expect(stdout).toBe('FLUI_COPY_REFUSED=scratch\n');
    });

    it('it says how the command ended', () => {
      expect(run([50 * GB], GB, 'sh -c "exit 7"').status).toBe(7);
    });
  });

  it.each([
    ['FLUI_COPY_REFUSED=damaged', /damaged or incomplete/],
    ['FLUI_COPY_REFUSED=moment', /Nothing was saved after the moment/],
    ['FLUI_COPY_REFUSED=scratch', /ran short of room/],
    ['FLUI_COPY_REFUSED=room', /no room/],
    [
      'FLUI_COPY_REFUSED=disk 12582912 5242880',
      /takes about 12 GB.*has 5 GB for it/,
    ],
    ['FLUI_COPY_REFUSED=version 17 16', /version 17/],
    [
      '[restore] REFUSED: the binary logs jump from 2 to 4. The storage was read whole.',
      /damaged/,
    ],
    [
      '[restore] REFUSED: the backup storage could not be read',
      /storage.*did not answer.*try again/s,
    ],
    [
      '[restore] REFUSED: no base backup exists in x',
      /storage.*did not answer.*try again/s,
    ],
    [
      '[restore] REFUSED: no base backup exists in x. The storage was read whole.',
      /no backup from before the moment/,
    ],
    [
      'pg_restore: error: could not read from input file: end of file',
      /damaged/,
    ],
    ['something else', /It ended with code 1\./],
  ])('%s is said in words', (log, words) => {
    expect(whyNotRestored('', log, 'It ended with code 1.')).toMatch(words);
  });

  it.each([
    ['failed to authenticate decrypted block - bad password?', /damaged/],
    ['Failed to cat: object not found', /no longer in its storage/],
    ['i/o timeout', /storage could not be read/],
  ])('say why it was not read whole: %s', (fetched, words) => {
    const why = (log: string) => whyNotRestored('', log, 'It ended.', fetched);
    expect(why('FLUI_COPY_REFUSED=unread')).toMatch(words);
    expect(why('something else')).toBe('It ended.');
  });

  it.each(families)(
    'of %s keep the rows of what failed out of what a base prints too',
    (_engine, family) => {
      const { here } = baseFiles(family as never, job);
      expect(here).toContain('bash /flui/quiet &');
      expect(here).not.toContain('bash /flui/copy');
    },
  );

  it('tell the disk of the server, where the files are laid down, from the one of the copy', () => {
    const full =
      'mbstream: No space left on device\n[restore] REFUSED: the base backup could not be extracted';
    expect(whyNotRestored(full, '', 'x')).toMatch(/server ran short of room/);
    const silent =
      '[restore] REFUSED: x did not start\nFLUI_COPY_REFUSED=scratch';
    expect(whyNotRestored(silent, '', 'x')).toMatch(/server ran short of room/);
    expect(whyNotRestored('', 'No space left on device', 'x')).toMatch(
      /database of the copy has no room/,
    );
  });
});
