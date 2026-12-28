/* eslint-disable sonarjs/misplaced-loop-counter --
   Each round looks again at what the rest of the test changes, and `i` only
   bounds how long. */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import type { RealDataAsk } from '../data/real/real-data-check.service';
import type { DataChoice } from '../data/real/real-data.core';
import {
  ALICE,
  ANSWERED,
  CloneWorld,
  OTHER_PROJECT,
  cloneWorld,
} from '../testing/clone-world';
import { STACK_ID, seal } from '../testing/stack-copy-world';

const FLUI_YAML = `apiVersion: flui.cloud/v1beta1
kind: Application
metadata:
  name: api
deploy:
  port: 3000
init:
  - name: anonymize
    sql: {service: db, file: db/anonymize.sql}
    on: [restored]
    anonymizes: true
    verify: {sql: "select count(*) from users where email like '%@acme.com'", expect: "0"}
  - name: migrate
    run: npm run migrate
    on: [empty, update, restored]
`;
const CACHE = 'umami-db';
const PART: DataChoice[] = [{ component: CACHE, use: 'copy' }];
const COPY: DataChoice[] = [{ component: 'postgres', use: 'copy' }, ...PART];
const EMPTY: DataChoice[] = [
  { component: 'postgres', use: 'copy' },
  { component: CACHE, use: 'empty' },
];
const ONLY_CACHE: DataChoice[] = [
  { component: 'postgres', use: 'empty' },
  ...PART,
];
const CODE = /^release (api|umami-umami)$/;
const DIGEST = `sha256:${'c'.repeat(64)}`;
const REDIS = `docker.io/library/redis:8-alpine@${DIGEST}`;
const GARAGE = `docker.io/dxflrs/garage:v2.5.0@${DIGEST}`;

interface Store {
  image: string;
  /** The first of its service, and the one its data goes through. */
  ports: [number, number];
  labels: Record<string, string>;
  /** What it signs in with, in the original. */
  env: Record<string, string>;
  /** As it is shown. */
  engine: string;
  /** Only in the job that copies it. */
  job: string;
}
const declared = (engine: string) => ({ 'flui.cloud/db-engine': engine });
/** Read and written again by a script of their own. */
const READ_AGAIN: Record<string, Store> = {
  meilisearch: {
    image: 'docker.io/getmeili/meilisearch:v1.59.0',
    ports: [7700, 7700],
    labels: declared('meilisearch'),
    env: { MEILI_MASTER_KEY: 'original-secret' },
    engine: 'meilisearch',
    job: 'numberOfDocuments',
  },
  clickhouse: {
    image: 'docker.io/clickhouse/clickhouse-server:26.8',
    ports: [8123, 9000],
    labels: { 'flui.cloud/catalog-app': 'clickhouse' },
    env: { CLICKHOUSE_PASSWORD: 'original-secret' },
    engine: 'clickhouse',
    job: 'clickhouse-client',
  },
  opensearch: {
    image: 'docker.io/opensearchproject/opensearch:3',
    ports: [9200, 9200],
    labels: declared('opensearch'),
    env: { OPENSEARCH_INITIAL_ADMIN_PASSWORD: 'original-secret' },
    engine: 'opensearch',
    job: 'point_in_time',
  },
  ferretdb: {
    image: 'ghcr.io/flui-cloud/postgres-documentdb:17-0.107.0',
    ports: [5432, 5432],
    labels: declared('postgres'),
    env: { POSTGRES_PASSWORD: 'original-secret' },
    engine: 'postgres',
    job: 'documentdb_api',
  },
};
const ENGINES = ['redis', 'garage', ...Object.keys(READ_AGAIN)];
const envOf = (env: Record<string, string>) =>
  Object.entries(env).map(([name, value]) => ({ name, value })) as never;

let w: CloneWorld;
const did = () => w.cluster.happened;
const cloning = () => w.cloneRow().cloning;
const now = () =>
  w.service.progress(ALICE, w.cloneRow().projectId, w.cloneRow().id);
const originalOf = (name: string) =>
  w.tables.apps.find((a) => a.stackId === STACK_ID && a.name === name);
const volumesOf = (stackId: string) =>
  [...w.cluster.objects.values()].filter(
    (o) =>
      o.kind === 'PersistentVolumeClaim' &&
      w.tables.apps.some(
        (a) =>
          a.id === o.metadata.labels['flui-app-id'] && a.stackId === stackId,
      ),
  ).length;
const copies = () =>
  w.cluster.made.filter(
    (o) => o.kind === 'Job' && o.metadata.name.startsWith('flui-copy-'),
  );
/** Which were filled, by what the way in was opened to. */
const filled = () => [
  ...new Set(
    w.cluster.made
      .filter((o) => o.kind === 'NetworkPolicy')
      .map((o) => o.spec.podSelector.matchLabels?.['flui-app-id'])
      .flatMap((id) => w.own().filter((a) => a.id === id))
      .map((a) => a.componentName),
  ),
];

/** The original of the clone, with the database of umami made another store. */
const world = (engine = 'redis') => {
  w = cloneWorld();
  Object.assign(w.cluster.files, {
    'flui.yaml': FLUI_YAML,
    'db/anonymize.sql': 'UPDATE users SET email = id;',
  });
  const store = originalOf(CACHE);
  const again = READ_AGAIN[engine];
  const imageRef = again
    ? `${again.image}@${DIGEST}`
    : engine === 'redis'
      ? REDIS
      : GARAGE;
  Object.assign(
    w.tables.revisions.find((r) => r.applicationId === store.id),
    { imageRef },
  );
  Object.assign(store, {
    imageRef,
    port: engine === 'redis' ? 6379 : 3900,
    labels: { ...store.labels, 'flui.cloud/db-engine': engine },
  });
  if (again) {
    const [port, own] = again.ports;
    Object.assign(store, {
      port,
      extraPorts: own === port ? null : [{ name: 'own', port: own }],
      labels: again.labels,
      env: envOf(again.env),
    });
    for (const { mountPath } of store.volumes) {
      w.cluster.answers.set(mountPath, 1e12);
    }
  } else if (engine === 'redis') {
    w.cluster.original.says +=
      '\nFLUI_COPY_NAME=redis\nFLUI_COPY_VERSION=8.12.0\nFLUI_COPY_KEYS=7';
  } else {
    store.env = [
      { name: 'GARAGE_DEFAULT_ACCESS_KEY', value: 'GKoriginal' },
      { name: 'GARAGE_DEFAULT_SECRET_KEY', value: 'original-secret' },
    ] as never;
    w.cluster.answers.set('ListBuckets', [{ id: 'b1' }]);
    w.cluster.answers.set('GetBucketInfo', {
      id: 'b1',
      globalAliases: ['photos'],
      bytes: 5000,
      objects: 3,
      keys: [
        {
          accessKeyId: 'GKoriginal',
          bucketLocalAliases: [],
          permissions: { read: true },
        },
      ],
    });
  }
  for (const app of w.tables.apps) w.cluster.volumeOf(app);
  w.cluster.happened.length = 0;
  w.cluster.made.length = 0;
};
const sure = (databases?: DataChoice[]): RealDataAsk => ({
  confirm: 'Shop',
  withoutAnonymization: true,
  databases,
});
const ask = async (databases?: DataChoice[], more: object = {}) => {
  const made = await w.service.create(
    ALICE,
    w.projectId,
    STACK_ID,
    { name: 'Shop two', ...ANSWERED, ...more },
    sure(databases),
  );
  const store = w.appOf(CACHE);
  const again = Object.values(READ_AGAIN).find((s) =>
    store.imageRef.startsWith(s.image),
  );
  if (again) {
    store.env = envOf(
      Object.fromEntries(Object.keys(again.env).map((k) => [k, 'copy-secret'])),
    );
  }
  if (store.port !== 3900) return made;
  // Made anew by its catalog entry, which this one has not.
  store.env = [
    { name: 'GARAGE_DEFAULT_ACCESS_KEY', value: 'GKcopy' },
    { name: 'GARAGE_DEFAULT_SECRET_KEY', value: 'copy-secret' },
  ] as never;
  return made;
};
const plan = (databases?: DataChoice[]) =>
  w.service.planWithData(ALICE, w.projectId, STACK_ID, {
    name: 'Shop two',
    ...ANSWERED,
    databases,
  });
const until = async (seen: () => boolean) => {
  for (let i = 0; !seen(); i++) {
    if (i > 60) throw new Error(`It never came: ${did().join(', ')}`);
    await w.executor.advance(w.cloneRow().id);
    if (!seen()) w.settleReleases();
  }
};

beforeEach(() => world());

it('has nothing written down of a dependency but what was chosen for it', async () => {
  w.tables.stacks[0].sharedDependencies = [
    { name: 'mail', applicationId: w.mail.id, onCopy: 'ask' as never },
  ];
  const choice = { name: 'mail', address: 'mail.example.org' };
  await ask(COPY, { dependencyChoices: [{ ...choice, more: 'x' }] });
  expect(cloning().dependencyChoices).toEqual([choice]);
});

describe('what a permanent copy takes of the data of the original', () => {
  it('leaves Redis empty unless it is asked for, and says so before, meanwhile and after', async () => {
    const left = (await plan()).realData;
    expect(left.choices).toEqual([
      expect.objectContaining({ component: 'postgres', use: 'copy' }),
      expect.objectContaining({
        component: CACHE,
        engine: 'redis',
        use: 'empty',
        uses: ['copy', 'empty'],
        confirm: null,
        origins: ['live'],
      }),
    ]);
    expect(left.startsEmpty).toContain(CACHE);
    expect(left.notes.join()).toContain(
      `"${CACHE}" starts empty unless you choose to copy it`,
    );
    await ask();
    expect((await now()).realData.choices).toEqual([
      { component: 'postgres', use: 'copy' },
      { component: CACHE, use: 'empty' },
    ]);
    await w.drive();
    expect(cloning()).toBeNull();
    expect(filled()).toEqual(['postgres']);
    // All that was copied has a step declared as anonymizing it.
    expect(w.cloneRow().copiedData).toMatchObject({ notAnonymized: false });
    expect([...w.released].sort()).toEqual([
      'api',
      'postgres',
      CACHE,
      'umami-umami',
    ]);
  });

  it.each(ENGINES)(
    'copies %s when it is taken, closed like a database until the code starts',
    async (engine) => {
      world(engine);
      const { realData, possible } = await plan(COPY);
      expect([possible, realData.refused]).toEqual([true, []]);
      expect(realData.databases.map((d) => d.engine)).toEqual([
        'postgres',
        READ_AGAIN[engine]?.engine ?? engine,
      ]);
      expect(realData.notAnonymized).toEqual([CACHE]);
      expect(realData.notes.join('\n')).toContain(
        'nothing keeps the copy apart',
      );
      expect(realData.notes.join('\n')).not.toContain('temporary instance');

      await ask(COPY);
      await until(() => copies().length === 2);
      const { id } = w.appOf(CACHE);
      const rules = [...w.cluster.objects.values()].filter(
        (o) => o.kind === 'NetworkPolicy',
      );
      const closed = rules.find((r) =>
        r.metadata.name.startsWith('flui-copied-data'),
      ).spec;
      expect(closed.podSelector.matchExpressions[0].values).toContain(id);
      expect(
        closed.ingress[0].from[0].podSelector.matchExpressions[0].values,
      ).toContain(id);
      expect(did().filter((d) => CODE.test(d))).toEqual([]);
      const way = w.cluster.made.filter(
        (o) => o.spec?.podSelector?.matchLabels?.['flui-app-id'] === id,
      );
      expect(way[0].spec.ingress[0].ports).toEqual([
        {
          protocol: 'TCP',
          port:
            READ_AGAIN[engine]?.ports[1] ?? (engine === 'redis' ? 6379 : 3900),
        },
      ]);
      await w.drive();
      expect(cloning()).toBeNull();
      expect(filled().sort()).toEqual(['postgres', CACHE]);
      expect(did().lastIndexOf('no way in')).toBeLessThan(
        did().findIndex((d) => CODE.test(d)),
      );
      expect(w.cloneRow().copiedData).toMatchObject({ notAnonymized: true });
      expect(volumesOf(STACK_ID)).toBe(2);
    },
  );

  it('runs no step made for copied data on what starts empty', async () => {
    await ask(ONLY_CACHE);
    await w.drive();
    expect(cloning()).toBeNull();
    expect(filled()).toEqual([CACHE]);
    expect(did()).not.toContain('step db/anonymize.sql');
    expect(did()).toContain('step npm run migrate');
  });

  it('is refused for what is no store of it, or with nothing to copy', async () => {
    const wrong: DataChoice[] = [{ component: 'api', use: 'copy' }];
    await expect(plan(wrong)).rejects.toThrow('The data of "api" cannot be');
    await expect(ask(wrong)).rejects.toThrow('The data of "api" cannot be');
    const none = ['postgres', CACHE].map((component) => ({
      component,
      use: 'empty' as const,
    }));
    const { possible, realData } = await plan(none);
    expect(possible).toBe(false);
    expect(realData.refused[0].reason).toContain('nothing would be copied');
    expect(realData.refused[0].reason).not.toContain('temporary instance');
    await expect(ask(none)).rejects.toMatchObject({ status: 409 });
    expect(w.tables.stacks).toHaveLength(1);
  });

  it('asks only about what is taken', async () => {
    await ask(EMPTY);
    await w.drive();
    const asked = w.asking.asked.flat();
    expect(asked).toContain('postgres');
    expect(asked).not.toContain(CACHE);
  });

  it('goes with Redis to another project of the cluster', async () => {
    await ask(COPY, { projectId: OTHER_PROJECT });
    await w.drive();
    expect(cloning()).toBeNull();
    expect(filled().sort()).toEqual(['postgres', CACHE]);
    expect(new Set(copies().map((j) => j.metadata.namespace))).toEqual(
      new Set(['p-shop']),
    );
  });
});

it('says before a new try that a key of the original stays, though its data starts empty now', async () => {
  const key = {
    component: 'umami-umami',
    variable: 'TWO_FACTOR_ENCRYPTION_KEY',
  };
  w.cluster.fails.set('redis-server', { exitCode: 1 });
  const { stackId } = await w.service.create(
    ALICE,
    w.projectId,
    STACK_ID,
    { name: 'Shop two', ...ANSWERED },
    { ...sure(COPY), dataKeys: [{ ...key, use: 'original' }] },
  );
  await w.drive();
  const again = (databases?: DataChoice[]) =>
    w.service.planDataAgain(ALICE, w.projectId, stackId, { databases });
  const said = ({ notes }: { notes: string[] }) =>
    notes.filter((n) => n.includes(key.variable));
  expect(said(await again())).toEqual([
    expect.stringContaining('is given the'),
  ]);
  const { dataKeys, notes, refused } = await again(EMPTY);
  expect([refused, dataKeys.filter((k) => k.name === key.variable)]).toEqual([
    [],
    [],
  ]);
  expect(said({ notes })).toEqual([
    expect.stringMatching(/^The copy keeps the .*until it is removed/),
  ]);
  await w.service.copyDataAgain(ALICE, w.projectId, stackId, sure(EMPTY));
  expect(cloning().realData).toMatchObject({ carriesKeys: true });
});

describe('a choice that leaves something out', () => {
  const LEFT_OUT = 'Nothing is said of "postgres"';

  it('can be looked at, and not asked for', async () => {
    expect((await plan(PART)).realData.choices.map((c) => c.use)).toEqual([
      'copy',
      'copy',
    ]);
    await expect(ask(PART)).rejects.toThrow(LEFT_OUT);
    expect(w.cloneRow()).toBeUndefined();
  });

  it('is not asked for in a new try either, whatever was asked before', async () => {
    w.cluster.fails.set('redis-server', { exitCode: 1 });
    const { stackId } = await ask(COPY);
    await w.drive();
    const again = (databases?: DataChoice[]) =>
      w.service.copyDataAgain(ALICE, w.projectId, stackId, sure(databases));
    await expect(again(PART)).rejects.toThrow(LEFT_OUT);
    expect(cloning().state).toBe('failed');
    await again();
    expect(cloning().realData.databases).toEqual(COPY);
  });
});

it('goes on with a copy that was begun, whatever room it has left there since', async () => {
  world('meilisearch');
  await ask(COPY);
  await until(() => copies().length === 2);
  const { data } = cloning();
  const run = data.runs.find((r) => r.component === w.appOf(CACHE).id);
  expect(run.kind).toBe('copy');
  run.state = 'starting';
  for (const { mountPath } of originalOf(CACHE).volumes) {
    w.cluster.answers.set(mountPath, 0);
  }
  w.cluster.original.says = 'FLUI_COPY_REFUSED=big 2 GB';
  await w.drive();
  expect(cloning()).toBeNull();
  expect(copies()).toHaveLength(2);
  expect(filled().sort()).toEqual(['postgres', CACHE]);
});

it('takes a store nobody was asked about, when it was recorded, for one that starts empty', async () => {
  await ask(COPY);
  cloning().realData.databases = PART;
  await w.drive();
  expect(cloning()).toBeNull();
  expect(filled()).toEqual([CACHE]);
});

it('does not ask again for the key of what starts empty now', async () => {
  const api = originalOf('Shop API');
  api.env = [
    ...api.env.filter((v) => v.name !== 'REPORTS_URL'),
    {
      ...api.env.find((v) => v.name === 'SESSION_SECRET'),
      name: 'FIELD_ENCRYPTION_KEY',
    },
  ];
  const key = { component: 'api', variable: 'FIELD_ENCRYPTION_KEY' };
  w.cluster.fails.set('redis-server', { exitCode: 1 });
  const { stackId } = await w.service.create(
    ALICE,
    w.projectId,
    STACK_ID,
    { name: 'Shop two', ...ANSWERED },
    { ...sure(COPY), dataKeys: [{ ...key, use: 'reencrypt' }] },
  );
  await w.drive();
  const plan = (databases?: DataChoice[]) =>
    w.service.planDataAgain(ALICE, w.projectId, stackId, { databases });
  const keys = ({ refused, dataKeys }: Awaited<ReturnType<typeof plan>>) => [
    refused,
    dataKeys.filter((k) => k.component === 'api').map((k) => k.use),
  ];
  expect(keys(await plan())).toEqual([[], ['reencrypt']]);
  expect(keys(await plan([{ component: 'postgres', use: 'empty' }]))).toEqual([
    [],
    [],
  ]);
});

describe('a permanent copy filled from a backup', () => {
  const TAKEN = '2026-12-20T10:00:00.000Z';
  const PAST: DataChoice[] = [
    {
      component: 'postgres',
      use: 'copy',
      from: 'backup',
      artifactId: '0b0c0d0e-0000-4000-8000-000000000001',
    },
    { component: CACHE, use: 'empty' },
  ];
  const past = () => {
    world();
    const { id, env } = originalOf('postgres');
    const database = env.find((e) => e.name === 'POSTGRES_DB').value;
    w.backups.kept.push({
      id: PAST[0].artifactId,
      engine: 'postgres-dump',
      engineClass: 'database',
      engineRef: 'one',
      createdAt: new Date(TAKEN),
      manifestSummary: {
        applicationId: id,
        contents: { database, tables: 3, bytes: 5000 },
      },
      locations: [{ destinationId: 'store', state: 'available' }],
    });
  };
  beforeEach(past);
  /** What reads the storage beside each load; a copy of what is there now has none. */
  const fromIt = () =>
    copies().map((o) => o.spec.template.spec.containers.at(-1).name);

  it('has it and nothing of now, and takes the same one again after a failure', async () => {
    w.cluster.fails.set('FLUI_COPY', { exitCode: 1 });
    const { stackId } = await ask(PAST);
    await w.drive();
    expect(cloning().state).toBe('failed');
    expect(volumesOf(stackId)).toBe(0);
    const [again] = (
      await w.service.planDataAgain(ALICE, w.projectId, stackId, {})
    ).choices;
    expect(again).toMatchObject(PAST[0]);
    w.cluster.fails.clear();
    w.cluster.made.length = 0;
    await w.service.copyDataAgain(ALICE, w.projectId, stackId, sure());
    expect((await now()).realData.choices[0]).toEqual({
      ...PAST[0],
      takenAt: TAKEN,
    });
    await w.drive();
    expect(cloning()).toBeNull();
    expect([filled(), copies().length, fromIt()]).toEqual([
      ['postgres'],
      1,
      ['fetch'],
    ]);
  });

  it('waits for a new one when that was asked, and starts with what is in it', async () => {
    const [{ id: _, createdAt: __, ...gives }] = w.backups.kept;
    const { protection } = w;
    Object.assign(protection, { gives, becomes: 'running' });
    protection.policies[0].scopeSelector.applicationIds.push(
      gives.manifestSummary.applicationId,
    );
    const { artifactId: ___, ...choice } = PAST[0];
    await ask([{ ...choice, fresh: true }, ...PAST.slice(1)]);
    for (let i = 0; i < 8; i++) {
      await w.executor.advance(w.cloneRow().id);
      w.settleReleases();
    }
    expect([copies().length, protection.jobs.length]).toEqual([0, 1]);
    protection.becomes = 'completed';
    await w.drive();
    expect(cloning()).toBeNull();
    expect([filled(), copies().length]).toEqual([['postgres'], 1]);
    expect(protection.jobs).toHaveLength(1);
  });

  /** What the stack shares stays where it is, so on another cluster an address goes in its place. */
  const there = (clusterId: string) => {
    w.tables.stacks[0].sharedDependencies = [
      { name: 'mail', applicationId: w.mail.id, onCopy: 'ask' as never },
    ];
    return {
      clusterId,
      dependencyChoices: [{ name: 'mail', address: 'mail.example.org' }],
    };
  };

  it('takes it to another cluster too, through a space that is gone when it runs', async () => {
    w.tables.clusters.find((c) => c.id === 'c1').kubeconfigEncrypted =
      seal('kc of the original');
    const { stackId } = await ask(PAST, there('c2'));
    w.through.clear();
    await until(() => copies().length === 1);
    const { namespace } = copies()[0].metadata;
    expect(namespace).toMatch(/^flui-copy-/);
    expect(w.cluster.objects.has(`Namespace/${namespace}`)).toBe(true);
    await w.drive();
    expect(cloning()).toBeNull();
    expect(w.own().every((a) => a.clusterId === 'c2')).toBe(true);
    expect([filled(), copies().length]).toEqual([['postgres'], 1]);
    expect(w.cluster.objects.has(`Namespace/${namespace}`)).toBe(false);
    expect([...w.through]).toEqual(['kc']);
    expect(stackId).not.toBe(STACK_ID);
  });

  it('is made of the backup the plan showed, and of no newer one, on another cluster', async () => {
    const newer = () =>
      w.backups.kept.push({
        ...w.backups.kept[0],
        id: '0b0c0d0e-0000-4000-8000-000000000002',
        createdAt: new Date('2026-12-26T10:00:00Z'),
      });
    const refusal = (asked: Promise<unknown>) =>
      asked.then(
        () => 'accepted',
        (e) => e.response?.message ?? e.message,
      );
    newer();
    const all = PAST.map(({ artifactId: _, ...c }) => c);
    for (const databases of [undefined, [], all]) {
      expect(await refusal(ask(databases, there('c2')))).toContain(
        'It is not said which backup "postgres" is filled from',
      );
    }
    w.backups.kept.pop();
    w.cluster.fails.set('FLUI_COPY', { exitCode: 1 });
    const { stackId } = await ask(PAST, there('c2'));
    await w.drive();
    newer();
    await w.service.copyDataAgain(ALICE, w.projectId, stackId, sure());
    expect(cloning().realData.databases[0]).toMatchObject(PAST[0]);
  });

  it.each(['c1', 'c2'])(
    'is given up while it is loaded on %s, and leaves nothing',
    async (clusterId) => {
      const { stackId } = await ask(PAST, there(clusterId));
      await until(() => copies().length === 1);
      await w.service.abandon(ALICE, w.projectId, stackId);
      for (let i = 0; cloning() && i < 20; i++) {
        await w.executor.advance(stackId);
        w.settleReleases();
      }
      expect(w.own()).toEqual([]);
      const left = [...w.cluster.objects.values()].filter(
        (o) => o.kind !== 'PersistentVolumeClaim',
      );
      expect(left).toEqual([]);
    },
  );

  it('can be cut short at any point and is loaded once', async () => {
    for (let dieAt = 1; ; dieAt++) {
      past();
      const { stackId } = await ask(PAST);
      w.life.dieAt = w.life.calls + dieAt;
      for (let i = 0; i < 80 && !w.life.dead; i++) {
        const next = await w.executor.advance(stackId).catch(() => 0);
        if (next === null && !w.life.dead) break;
        w.settleReleases();
      }
      const died = w.life.dead;
      w.revive();
      if (cloning()) await w.drive(80);
      await w.queue.round();
      expect([dieAt, cloning(), filled(), copies().length]).toEqual([
        dieAt,
        null,
        ['postgres'],
        1,
      ]);
      if (!died) {
        expect(dieAt).toBeGreaterThan(50);
        break;
      }
    }
  }, 120_000);
});

describe.each(ENGINES)('a permanent copy that takes %s and stops', (engine) => {
  beforeEach(() => world(engine));
  const COPY_FAILS =
    READ_AGAIN[engine]?.job ?? (engine === 'redis' ? 'redis-server' : 'rclone');

  it('takes the data away with what a server keeps in memory, and copies the same again', async () => {
    w.cluster.fails.set(COPY_FAILS, { exitCode: 1 });
    const { stackId } = await ask(COPY);
    await w.drive();
    expect(cloning().state).toBe('failed');
    expect(cloning().error).toContain('not copied');
    expect(volumesOf(stackId)).toBe(0);
    // Before its volume goes: one that still ran would write it again.
    const at = did().indexOf(`stop ${CACHE}`);
    expect(at).toBeGreaterThan(-1);
    expect(did().findIndex((d) => d.startsWith('drop'))).toBeGreaterThan(at);
    expect(volumesOf(STACK_ID)).toBe(2);

    const { choices } = await w.service.planDataAgain(
      ALICE,
      w.projectId,
      stackId,
      {},
    );
    expect(choices.map((c) => c.use)).toEqual(['copy', 'copy']);
    w.cluster.fails.clear();
    w.cluster.made.length = 0;
    await w.service.copyDataAgain(ALICE, w.projectId, stackId, sure());
    expect((await now()).realData.choices).toContainEqual(PART[0]);
    await w.drive();
    expect(cloning()).toBeNull();
    expect(filled().sort()).toEqual(['postgres', CACHE]);
  });

  it('takes another choice when one is made, and keeps the rest of the first', async () => {
    w.cluster.fails.set(COPY_FAILS, { exitCode: 1 });
    const { stackId } = await ask(COPY);
    await w.drive();
    w.cluster.fails.clear();
    w.cluster.made.length = 0;
    const other = (databases: DataChoice[]) =>
      w.service.planDataAgain(ALICE, w.projectId, stackId, { databases });
    const uses = async (databases: DataChoice[]) =>
      (await other(databases)).choices.map((c) => c.use);
    expect(await uses([{ component: 'postgres', use: 'empty' }])).toEqual([
      'empty',
      'copy',
    ]);
    expect(await uses(EMPTY)).toEqual(['copy', 'empty']);
    await w.service.copyDataAgain(ALICE, w.projectId, stackId, sure(EMPTY));
    await w.drive();
    expect(cloning()).toBeNull();
    expect(filled()).toEqual(['postgres']);
  });

  it('saves nothing and puts nothing back, which only temporary instances do', async () => {
    w.cluster.fails.set(COPY_FAILS, { exitCode: 1 });
    const { stackId } = await ask(COPY);
    const seen = new Set<string>();
    const look = async () => {
      for (let i = 0; cloning()?.state !== 'failed' && i < 80; i++) {
        if ((await w.executor.advance(stackId)) === null) break;
        w.settleReleases();
        for (const [key, value] of Object.entries(cloning()?.data ?? {})) {
          if (value !== undefined) seen.add(key);
        }
      }
    };
    await look();
    w.cluster.fails.clear();
    await w.service.copyDataAgain(ALICE, w.projectId, stackId, sure());
    await look();
    expect(cloning()).toBeNull();
    expect([...seen]).toContain('real');
    for (const only of ['saved', 'saving', 'restoring', 'emptied']) {
      expect([...seen]).not.toContain(only);
    }
  });

  it('is given up halfway, and leaves nothing', async () => {
    const { stackId } = await ask(COPY);
    await until(() => copies().length === 2);
    await w.service.abandon(ALICE, w.projectId, stackId);
    for (let i = 0; cloning() && i < 20; i++) {
      await w.executor.advance(stackId);
      w.settleReleases();
    }
    expect(w.cloneRow().deletedAt).toEqual(expect.any(Date));
    expect(w.own()).toEqual([]);
    const left = [...w.cluster.objects.values()].filter(
      (o) => o.kind !== 'PersistentVolumeClaim',
    );
    expect(left).toEqual([]);
    expect(volumesOf(STACK_ID)).toBe(2);
  });

  it('can be cut short at any point and ends the same', async () => {
    for (let dieAt = 1; ; dieAt++) {
      world(engine);
      const { stackId } = await ask(COPY);
      w.life.dieAt = w.life.calls + dieAt;
      for (let i = 0; i < 80 && !w.life.dead; i++) {
        const next = await w.executor.advance(stackId).catch(() => 0);
        if (next === null && !w.life.dead) break;
        w.settleReleases();
      }
      const died = w.life.dead;
      w.revive();
      if (cloning()) await w.drive(80);
      await w.queue.round();
      expect([dieAt, cloning(), filled().sort()]).toEqual([
        dieAt,
        null,
        ['postgres', CACHE],
      ]);
      const first = did().findIndex((d) => CODE.test(d));
      expect([dieAt, first > did().lastIndexOf('no way in')]).toEqual([
        dieAt,
        true,
      ]);
      if (!died) {
        expect(dieAt).toBeGreaterThan(50);
        break;
      }
    }
  }, 120_000);
});
