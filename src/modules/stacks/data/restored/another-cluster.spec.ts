/* eslint-disable sonarjs/misplaced-loop-counter --
   Each round looks again at what the rest of the test changes, and `i` only
   bounds how long. */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { COPY_SPACE_LABEL } from '../../../infrastructure/egress/egress-policy.core';
import { StackInstanceState as S } from '../../core/stack-instance-state.core';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../../testing/executor-world';
import { seal } from '../../testing/stack-copy-world';
import type { InstanceData } from '../instance-data.core';
import type { DataChoice } from '../real/real-data.core';
import { codedWords } from '../../testing/copy-note-words';

const USER = { userId: REQUESTER } as never;
const BACKUP = '0b0c0d0e-0000-4000-8000-000000000001';
const KEYS = 'key-of-the-backups';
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
`;

let w: ExecutorWorld;
const did = () => w.cluster.happened;
const loads = () => did().filter((d) => d.startsWith('copy'));
const data = () => (w.instance as unknown as { data: InstanceData }).data;
const originals = () => w.tables.apps.filter((a) => !a.stackInstanceId);
const postgres = () => originals().find((a) => a.componentName === 'postgres');
const there = (kind: string) =>
  [...w.cluster.objects.values()].filter((o) => o.kind === kind);
const spaces = () => there('Namespace');
const holdKeys = () =>
  there('Secret').filter((o) =>
    Object.values((o.data ?? {}) as Record<string, string>).some((v) =>
      Buffer.from(v, 'base64').toString().includes(KEYS),
    ),
  );

/** The original is on a cluster of its own, whose credentials must never be used to load anything. */
const bare = async () => {
  w = await executorWorld();
  Object.assign(w.cluster.files, {
    'flui.yaml': FLUI_YAML,
    'db/anonymize.sql': 'UPDATE users SET email = id;',
  });
  w.recordOtherwise(({ source }) => {
    source.clusterId = 'c0';
  });
  for (const app of originals()) app.clusterId = 'c0';
  w.tables.clusters.push({
    id: 'c0',
    name: 'origin',
    kubeconfigEncrypted: seal('kc of the original'),
  } as never);
  w.backups.kept.push({
    id: BACKUP,
    engine: 'postgres-dump',
    engineClass: 'database',
    engineRef: BACKUP,
    engineVersion: '17.6',
    sizeBytes: '5000',
    createdAt: new Date('2026-12-20T10:00:00Z'),
    manifestSummary: {
      applicationId: postgres().id,
      identities: { user: 'postgres-q1w2e3', database: 'postgres-q1w2e3' },
      contents: { database: 'postgres-q1w2e3', tables: 12, bytes: 1024 ** 2 },
    },
    metadata: {},
    locations: [{ destinationId: 'store', state: 'available' }],
  });
};
const FROM_BACKUP: DataChoice = {
  component: 'postgres',
  use: 'copy',
  from: 'backup',
  artifactId: BACKUP,
};
const EMPTY: DataChoice = { component: 'umami-db', use: 'empty' };
const world = async () => {
  await bare();
  Object.assign(w.instance, {
    realData: {
      by: REQUESTER,
      confirmation: 'Shop',
      at: new Date().toISOString(),
      generation: 1,
      databases: [
        {
          ...FROM_BACKUP,
          destinationId: 'store',
          takenAt: '2026-12-20T10:00:00.000Z',
        },
        EMPTY,
      ],
    },
    dataWanted: { again: { generation: 1, from: 'real' } },
  });
  w.through.clear();
};
const untilLoading = async () => {
  for (let i = 0; !loads().length; i++) {
    if (i > 30) throw new Error('Nothing was loaded');
    await w.executor.advance(INSTANCE);
    if (!loads().length) w.settleReleases();
  }
};
const nothingLeft = () => {
  expect(w.cluster.jobs()).toEqual([]);
  expect(spaces()).toEqual([]);
  expect(holdKeys()).toEqual([]);
};
const throughDeaths = async (begin: () => Promise<void>, dieAt: number) => {
  await begin();
  w.life.dieAt = dieAt;
  for (let i = 0; i < 80; i++) {
    try {
      return await w.drive();
    } catch {
      w.revive();
    }
  }
  return null;
};
const foresee = (databases?: DataChoice[]) =>
  w.service
    .foreseeFromOriginal(USER, w.instance.projectId, INSTANCE, { databases })
    .then((r) => r.foreseen);

describe('the data of a backup in a copy on another cluster', () => {
  it('is loaded there, in a space of its own that is gone before any step runs', async () => {
    await world();
    await untilLoading();
    const [space] = spaces();
    const [run] = data().runs.filter((r) => r.kind === 'copy');
    expect(space.metadata.labels[COPY_SPACE_LABEL]).toBe(run.id);
    expect(run.place).toBe(space.metadata.name);
    expect(w.cluster.jobs()[0].metadata.namespace).toBe(space.metadata.name);
    expect(holdKeys().map((s) => s.metadata.namespace)).toEqual([
      space.metadata.name,
    ]);
    expect(did().indexOf('way out')).toBeLessThan(did().indexOf(loads()[0]));
    w.settleReleases();
    expect(await w.drive()).toBe(S.READY);
    nothingLeft();
    expect(did().indexOf('drop space')).toBeLessThan(
      did().indexOf('step db/anonymize.sql'),
    );
    expect(did().at(-1)).toBe('publish');
    expect(data().real).toMatchObject({ state: 'ready' });
  });

  it('asks nothing of the cluster of the original, which may be off', async () => {
    await world();
    for (const { id } of originals()) w.cluster.original.down.add(id);
    expect(await w.drive()).toBe(S.READY);
    expect([...w.through]).toEqual(['kc']);
  });

  it('lets that one job out, and nothing of the copy', async () => {
    await world();
    await untilLoading();
    const place = spaces()[0].metadata.name;
    const out = there('NetworkPolicy').filter((p) =>
      p.spec.policyTypes.includes('Egress'),
    );
    expect(out.map((p) => p.metadata.namespace)).toEqual([place]);
    const [, database, archive] = out[0].spec.egress;
    expect(out[0].spec).toMatchObject({ podSelector: {}, ingress: [] });
    expect(database).toEqual({
      to: [
        {
          namespaceSelector: {
            matchLabels: {
              'kubernetes.io/metadata.name': w.instance.namespace,
            },
          },
          podSelector: {
            matchLabels: { 'flui-app-id': w.appOf('api-db').id },
          },
        },
      ],
      ports: [{ protocol: 'TCP', port: 5432 }],
    });
    expect(archive.ports).toEqual([{ protocol: 'TCP', port: 443 }]);
    const [{ ipBlock }] = archive.to;
    expect(ipBlock.cidr).toBe('0.0.0.0/0');
    expect(ipBlock.except).toEqual(
      expect.arrayContaining([
        '10.0.0.0/8',
        '169.254.0.0/16',
        '203.0.113.7/32',
        '203.0.113.8/32',
      ]),
    );
  });

  it.each([
    ['on a private network', '10.1.2.3', 'http://minio.example.com:9000', 9000],
    ['on a server of Flui', '203.0.113.7', 's3.example.com', 443],
  ])(
    'reaches only its address when the storage is %s',
    async (_where, address, at, port) => {
      await world();
      Object.assign(w.backups, { at, answers: [address] });
      await untilLoading();
      const out = there('NetworkPolicy').find(
        (p) => p.metadata.name === 'flui-copy',
      );
      expect(out.spec.egress[2]).toEqual({
        to: [{ ipBlock: { cidr: `${address}/32` } }],
        ports: [{ protocol: 'TCP', port }],
      });
    },
  );

  it('is one load, and leaves nothing, wherever the worker dies', async () => {
    await world();
    const before = w.life.calls;
    expect(await w.drive()).toBe(S.READY);
    const total = w.life.calls;
    for (let dieAt = before + 1; dieAt <= total; dieAt++) {
      expect([dieAt, await throughDeaths(world, dieAt)]).toEqual([
        dieAt,
        S.READY,
      ]);
      expect([dieAt, loads()]).toEqual([dieAt, [expect.any(String)]]);
      nothingLeft();
    }
  });

  it('leaves nothing when it fails, wherever the worker dies', async () => {
    const failing = async () => {
      await world();
      w.cluster.fails.set('FLUI_COPY', { exitCode: 1 });
    };
    await failing();
    const before = w.life.calls;
    expect(await w.drive()).toBe(S.FAILED);
    const total = w.life.calls;
    for (let dieAt = before + 1; dieAt <= total; dieAt++) {
      expect([dieAt, await throughDeaths(failing, dieAt)]).toEqual([
        dieAt,
        S.FAILED,
      ]);
      nothingLeft();
      expect(did()).not.toContain('publish');
    }
  });

  it('prepares nothing while its space is still there', async () => {
    await world();
    await untilLoading();
    w.cluster.stuck.add(spaces()[0].metadata.name);
    w.settleReleases();
    for (let i = 0; i < 6; i++) await w.executor.advance(INSTANCE);
    expect(did()).not.toContain('step db/anonymize.sql');
    w.cluster.stuck.clear();
    expect(await w.drive()).toBe(S.READY);
    nothingLeft();
  });

  const ofItsOwn = () => {
    const image = `postgres@sha256:${'a'.repeat(64)}`;
    w.backups.kept[0].manifestSummary.origin = { image };
    return image;
  };
  const imageOfLoad = () =>
    w.cluster.jobs()[0].spec.template.spec.containers[0].image;

  it('reads a dump with the image of the copy, which is there for certain', async () => {
    await world();
    ofItsOwn();
    await untilLoading();
    expect(imageOfLoad()).toBe('postgres:17');
  });

  it('is given up within minutes, saying which, when the image that opens it is not there', async () => {
    await world();
    w.backups.moments = true;
    const image = ofItsOwn();
    await untilLoading();
    expect(imageOfLoad()).toBe(image);
    w.cluster.said.place = 'no image';
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain(
      `The image ${image} could not be downloaded`,
    );
    nothingLeft();
  });

  it('goes with whoever may no longer copy it', async () => {
    await world();
    await untilLoading();
    w.access.refuses.add('data:copy');
    expect(await w.drive()).toBe(S.FAILED);
    nothingLeft();
  });

  const inside = (space: string) =>
    [...w.cluster.objects.values()].filter(
      (o) => o.metadata.namespace === space,
    );

  it('writes nothing in a space that is not its own, and leaves it there', async () => {
    await world();
    w.cluster.said.spaceOf = 'another';
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('is used by something else');
    expect(spaces()).toHaveLength(1);
    expect(inside(spaces()[0].metadata.name)).toEqual([]);
    expect(loads()).toEqual([]);
    expect(holdKeys()).toEqual([]);
  });

  it('takes away what is its own, and is not held up, when its space was taken over meanwhile', async () => {
    await world();
    w.cluster.said.pullsWith = 'registry';
    w.cluster.objects.set('Secret/registry', {
      kind: 'Secret',
      metadata: { name: 'registry' },
      data: {},
    } as never);
    await untilLoading();
    const [{ metadata }] = spaces();
    expect(inside(metadata.name).map((o) => o.metadata.name)).toContain(
      'registry',
    );
    metadata.labels[COPY_SPACE_LABEL] = 'another';
    w.settleReleases();
    expect(await w.drive()).toBe(S.READY);
    expect(spaces()).toHaveLength(1);
    expect(
      inside(metadata.name).filter((o) => o.kind !== 'NetworkPolicy'),
    ).toEqual([]);
  });

  it('gives no keys to a load whose space was taken over', async () => {
    await world();
    await untilLoading();
    const [{ metadata }] = spaces();
    metadata.labels[COPY_SPACE_LABEL] = 'another';
    for (const { metadata: key } of holdKeys()) {
      w.cluster.objects.delete(`Secret/${key.name}`);
    }
    for (let i = 0; i < 20 && w.instance.state !== S.FAILED; i++) {
      await w.executor.advance(INSTANCE);
      expect(holdKeys()).toEqual([]);
    }
    expect(w.instance.lastError).toContain('is used by something else');
    expect(w.cluster.jobs()).toEqual([]);
  });

  it('is refused when the original was deleted', async () => {
    await world();
    postgres().deletedAt = new Date();
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('The original no longer exists');
    nothingLeft();
  });
});

describe('what is seen before data goes to another cluster', () => {
  beforeEach(async () => {
    await bare();
    await w.drive();
  });

  it('comes from the last backup when nothing is said, and only that is offered', async () => {
    const seen = await foresee();
    expect(seen.choices).toMatchObject([
      { component: 'postgres', from: 'backup', origins: ['backup'] },
      { component: 'umami-db', from: 'backup', origins: ['backup'] },
    ]);
    expect(seen.choices[0].artifactId).toBe(BACKUP);
    expect(seen.refused).toEqual([
      {
        component: 'umami-db',
        field: null,
        reason: 'There is no backup of this database that can still be read.',
      },
    ]);
    expect(seen.choices[0].noBackups).toBeUndefined();
    expect(seen.choices[1]).toMatchObject({
      use: 'copy',
      noBackups: { code: 'none' },
      newBackup: { possible: false, code: 'not_protected' },
    });
  });

  const NEWER = '0b0c0d0e-0000-4000-8000-000000000002';
  const OTHER = '0b0c0d0e-0000-4000-8000-000000000009';
  const SURE = { confirm: 'Shop', withoutAnonymization: true };
  /** Both databases can come from a backup, and a newer one of the first is taken after the plan. */
  const aNewerOne = () => {
    const [kept] = w.backups.kept;
    const other = originals().find((a) => a.componentName === 'umami-db');
    const database = other.env.find((e) => e.name === 'POSTGRES_DB').value;
    w.backups.kept.push({
      ...kept,
      id: OTHER,
      engineVersion: '15.4',
      manifestSummary: {
        applicationId: other.id,
        contents: { database, tables: 2, bytes: 1024 },
      },
    });
    w.backups.kept.push({
      ...kept,
      id: NEWER,
      createdAt: new Date('2026-12-26T10:00:00Z'),
    });
  };
  const refusal = (asked: Promise<unknown>): Promise<string> =>
    asked.then(
      () => 'accepted',
      (e) => e.response?.message ?? e.message,
    );
  const again = (databases?: DataChoice[]) =>
    w.service.recreateFromOriginal(USER, w.instance.projectId, INSTANCE, {
      ...SURE,
      databases,
    });
  const make = (databases?: DataChoice[]) =>
    w.service.create(USER, {
      projectId: w.instance.projectId,
      stackId: w.instance.stackId,
      clusterId: 'c1',
      origin: { via: 'api' },
      answers: {
        api: { STRIPE_KEY: { use: 'nothing' }, PARTNER_URL: { use: 'source' } },
      },
      dependencyChoices: [{ name: 'mail', address: 'mail.example.org' }],
      realData: { ...SURE, databases },
    } as never);

  it.each([
    ['put into one that is there', again],
    ['taken into a new one', make],
  ])(
    'is not %s from a backup the plan did not show',
    async (_what, yes: (d?: DataChoice[]) => Promise<unknown>) => {
      const seen = await foresee([FROM_BACKUP, EMPTY]);
      w.tables.stacks[0].clusterId = 'c0';
      aNewerOne();
      const which = 'It is not said which backup "postgres" is filled from';
      expect(await refusal(yes())).toContain(which);
      expect(await refusal(yes([]))).toContain(which);
      expect(await refusal(yes([FROM_BACKUP]))).toContain(
        'Nothing is said of "umami-db"',
      );
      expect(w.admission.asked).toEqual([]);
      const shown = seen.choices.map(
        ({ component, use, from, artifactId }) => ({
          component,
          use,
          ...(from ? { from, artifactId } : {}),
        }),
      );
      await yes(shown);
      const recorded = w.admission.asked[0]?.realData ?? w.instance.realData;
      expect(recorded.databases[0]).toMatchObject({ artifactId: BACKUP });
    },
  );

  it('says what the job may reach, without calling it only the storage', async () => {
    const seen = await foresee([FROM_BACKUP, EMPTY]);
    expect(seen.refused).toEqual([]);
    const notes = codedWords(seen.noted).join('\n');
    expect(notes).toContain('it is read from s3.example.com by a job');
    expect(notes).toContain('every address on the internet on port 443');
    expect(notes).toContain('never get that way out');
    w.backups.answers = ['10.1.2.3'];
    expect(
      codedWords((await foresee([FROM_BACKUP, EMPTY])).noted).join('\n'),
    ).toContain('that storage and nothing else outside');
  });

  it('says that the job goes past the rule of the cluster on what applications reach', async () => {
    const said = async (ports: number[] | null) => {
      const here = w.tables.clusters.find((c) => c.id === 'c1');
      here.egressPolicy = ports && {
        ports: ports.map((port) => ({ port, protocol: 'TCP' as const })),
      };
      return codedWords((await foresee([FROM_BACKUP, EMPTY])).noted).join('\n');
    };
    const past = 'does not let its applications out on port 443. This job uses';
    expect(await said([])).toContain(past);
    expect(await said([80])).toContain(past);
    expect(await said([443])).not.toContain(past);
    expect(await said(null)).not.toContain(past);
  });

  it('never offers the data of now for a backup the copy is too old for', async () => {
    w.backups.kept[0].engineVersion = '18.1';
    const [{ reason }] = (await foresee([FROM_BACKUP, EMPTY])).refused;
    expect(reason).toContain('is older and cannot take its data');
    expect(reason).not.toContain('as it is now');
    expect(reason).toContain('let it start empty');
  });

  it.each([
    ['live', { ...FROM_BACKUP, from: 'live', artifactId: undefined }],
    ['of no origin', { component: 'postgres', use: 'copy' }],
  ])('never comes straight from the original: %s', async (_what, asked) => {
    const { refused } = await foresee([asked as DataChoice, EMPTY]);
    expect(refused[0].reason).toContain('comes from a backup only');
    expect([...w.through]).not.toContain('kc of the original');
  });

  it.each([
    [
      'answers only in the cluster of the original',
      'http://minio:9000',
      ['10.1.2.3'],
    ],
    [
      'answers only in the cluster of the original',
      'http://s3.example.com',
      ['10.43.7.7'],
    ],
    ['has no address', 'https://s3.example.com', []],
  ])('is refused when its storage %s', async (_what, at, answers) => {
    Object.assign(w.backups, { at, answers });
    const { refused } = await foresee([FROM_BACKUP, EMPTY]);
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toMatch(/another (one|cluster)/);
  });

  it('is foreseen also when the cluster of the original is off', async () => {
    w.tables.clusters.find((c) => c.id === 'c0').kubeconfigEncrypted = null;
    expect((await foresee([FROM_BACKUP, EMPTY])).refused).toEqual([]);
  });
});

it('opens a continuous backup with the server it was taken from, when that is known', async () => {
  await bare();
  w.backups.moments = true;
  const [kept] = w.backups.kept;
  kept.engineVersion = '16.4';
  const wrong = async () =>
    (await foresee([FROM_BACKUP, EMPTY])).refused.map((r) => r.reason).join();
  expect(await wrong()).toMatch(/version 16 .* version 17/);
  const [repository] = postgres().imageRef.split(/[:@]/);
  kept.manifestSummary.origin = {
    image: `${repository}@sha256:${'a'.repeat(64)}`,
  };
  expect(await wrong()).toBe('');
});

describe('a new backup of an original on another cluster', () => {
  const FRESH: DataChoice = {
    component: 'postgres',
    use: 'copy',
    from: 'backup',
    fresh: true,
  };
  const fresh = async () => {
    await bare();
    w.protection.policies[0].scopeSelector.applicationIds = [postgres().id];
    const [{ id: _, createdAt: __, ...gives }] = w.backups.kept;
    w.protection.gives = gives;
  };

  it('says all of it before, and asks the original there', async () => {
    await fresh();
    w.cluster.original.says = w.cluster.original.says.replace(
      'DATABASE=shop',
      'DATABASE=postgres-q1w2e3',
    );
    const seen = await foresee([FRESH, EMPTY]);
    expect(seen.refused).toEqual([]);
    expect(seen.choices[0]).toMatchObject({ origins: ['backup'], fresh: true });
    const notes = codedWords(seen.noted).join('\n');
    expect(notes).toContain('a new backup of it is taken first');
    expect(notes).toContain('by a job on the cluster of the copy');
    expect([...w.through]).toContain('kc of the original');
  });

  it('cannot be taken while the cluster of the original is not known', async () => {
    await fresh();
    w.tables.clusters.find((c) => c.id === 'c0').kubeconfigEncrypted = null;
    const [{ reason }] = (await foresee([FRESH, EMPTY])).refused;
    expect(reason).toContain('cannot be reached, so no new backup');
    const { choices, refused } = await foresee([FROM_BACKUP, EMPTY]);
    expect(refused).toEqual([]);
    expect(choices[0].newBackup).toEqual({
      possible: false,
      code: 'unreachable',
      reason,
    });
  });

  it('is loaded from its storage as any other', async () => {
    await world();
    w.protection.policies[0].scopeSelector.applicationIds = [postgres().id];
    const [{ id: _, createdAt: __, ...gives }] = w.backups.kept;
    w.protection.gives = gives;
    w.instance.realData.databases = [FRESH, EMPTY];
    w.through.clear();
    expect(await w.drive()).toBe(S.READY);
    expect(w.protection.jobs).toHaveLength(1);
    const [run] = data().runs.filter((r) => r.kind === 'copy');
    expect(run.backup.artifactId).toBe('taken-1');
    expect(run.place).toMatch(/^flui-copy-/);
    expect([...w.through]).toEqual(['kc']);
    nothingLeft();
  });
});
