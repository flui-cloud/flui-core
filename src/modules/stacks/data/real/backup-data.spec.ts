/* eslint-disable sonarjs/misplaced-loop-counter --
   Each round looks again at what the rest of the test changes, and `i` only
   bounds how long. */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { StackInstanceState as S } from '../../core/stack-instance-state.core';
import { chosenDataClause } from '../../dto/stack-real-data.dto';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../../testing/executor-world';
import type { InstanceData } from '../instance-data.core';
import { DataChoice, realDataView } from './real-data.core';
import { codedWords } from '../../testing/copy-note-words';

const USER = { userId: REQUESTER } as never;
const VERIFY = "like '%@acme.com'";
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
const OLD = '0b0c0d0e-0000-4000-8000-000000000001';
const NEW = '0b0c0d0e-0000-4000-8000-000000000002';
const OF_UMAMI = '0b0c0d0e-0000-4000-8000-000000000003';
const KEYS_OF_THE_BACKUPS = 'key-of-the-backups';

let w: ExecutorWorld;
const did = () => w.cluster.happened;
const loads = () => did().filter((d) => d.startsWith('copy'));
const data = () => (w.instance as unknown as { data: InstanceData }).data;
const idOf = (name: string) =>
  w.tables.apps.find((a) => a.componentName === name || a.name === name).id;
const backup = (
  id: string,
  takenAt: string,
  of = 'postgres',
  contents: object | null = {
    database: 'postgres-q1w2e3',
    tables: 12,
    bytes: 300 * 1024 ** 2,
  },
) => ({
  id,
  engine: 'postgres-dump',
  engineClass: 'database',
  engineRef: id,
  engineVersion: of === 'umami-db' ? '15.4' : '17.6',
  sizeBytes: '5000',
  createdAt: new Date(takenAt),
  manifestSummary: {
    applicationId: idOf(of),
    identities: { user: 'postgres-q1w2e3', database: 'postgres-q1w2e3' },
    ...(contents ? { contents } : {}),
  },
  metadata: {},
  locations: [{ destinationId: 'store', state: 'available' }],
});
const bare = async () => {
  w = await executorWorld();
  Object.assign(w.cluster.files, {
    'flui.yaml': FLUI_YAML,
    'db/anonymize.sql': 'UPDATE users SET email = id;',
  });
  w.backups.kept.push(
    backup(OLD, '2026-12-20T10:00:00Z'),
    backup(NEW, '2026-12-21T10:00:00Z'),
    backup(OF_UMAMI, '2026-12-21T11:00:00Z', 'umami-db', {
      database: 'umami',
      tables: 5,
      bytes: 1024 ** 2,
    }),
  );
};
/** Asked for already, with its database from the older of its backups. */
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
          component: 'postgres',
          use: 'copy',
          from: 'backup',
          artifactId: OLD,
          destinationId: 'store',
          takenAt: '2026-12-20T10:00:00.000Z',
        },
        { component: 'umami-db', use: 'empty' },
      ],
    },
    dataWanted: { again: { generation: 1, from: 'real' } },
  });
};
const secrets = () =>
  [...w.cluster.objects.values()].filter(
    (o) =>
      o.kind === 'Secret' &&
      Object.values((o.data ?? {}) as Record<string, string>).some((v) =>
        Buffer.from(v, 'base64').toString().includes(KEYS_OF_THE_BACKUPS),
      ),
  );
const nothingLeft = () => {
  expect(w.cluster.jobs()).toEqual([]);
  expect(
    [...w.cluster.objects.values()].filter((o) =>
      ['Secret', 'NetworkPolicy', 'PersistentVolumeClaim'].includes(o.kind),
    ),
  ).toEqual([]);
  expect(did()).not.toContain('publish');
};
/** One step at a time, until the load is on its way. */
const untilLoading = async () => {
  for (let i = 0; !loads().length; i++) {
    if (i > 30) throw new Error('Nothing was loaded');
    await w.executor.advance(INSTANCE);
    if (!loads().length) w.settleReleases();
  }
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

describe('an instance with the data of a backup', () => {
  it('is filled by a job next to the original, and closed until all of it is checked', async () => {
    await world();
    expect(await w.drive()).toBe(S.READY);
    const at = (what: string) => did().indexOf(what);
    const release = did().findIndex((d) =>
      /^release (api|umami-umami)( |$)/.test(d),
    );
    expect(loads()).toHaveLength(1);
    expect(did().lastIndexOf('no way in')).toBeLessThan(
      at('step db/anonymize.sql'),
    );
    expect(at('step db/anonymize.sql')).toBeLessThan(release);
    expect(did().at(-1)).toBe('publish');
    const job = w.cluster.made.find(
      (o) => o.kind === 'Job' && o.metadata.name.startsWith('flui-copy-'),
    );
    expect(job.metadata.namespace).toBe('p-shop');
  });

  it('never has the keys of the backups, which go when the load is over', async () => {
    await world();
    await untilLoading();
    expect(secrets().map((s) => s.metadata.namespace)).toEqual(['p-shop']);
    w.settleReleases();
    await w.executor.advance(INSTANCE);
    expect(secrets()).toEqual([]);
    await w.drive();
    expect(JSON.stringify([w.instance, w.own()])).not.toContain(
      KEYS_OF_THE_BACKUPS,
    );
  });

  it('is filled also when the original does not run', async () => {
    await world();
    w.cluster.original.down.add(idOf('postgres'));
    expect(await w.drive()).toBe(S.READY);
  });

  it('has which backup and which run written down before anything is started', async () => {
    await world();
    const { objects } = w.cluster;
    const set = objects.set.bind(objects);
    let written: unknown;
    objects.set = (name, object) => {
      if (name.startsWith('Job/flui-copy-')) {
        written ??= structuredClone(data().runs.at(-1));
      }
      return set(name, object);
    };
    await untilLoading();
    expect(written).toMatchObject({
      kind: 'copy',
      state: 'starting',
      startedAt: expect.any(String),
      backup: { artifactId: OLD, destinationId: 'store' },
    });
  });

  it('is brought to a moment when that was asked', async () => {
    await world();
    w.backups.moments = true;
    const at = '2026-12-20T12:00:00.000Z';
    Object.assign(w.instance.realData.databases[0], { at });
    expect(await w.drive()).toBe(S.READY);
    expect(w.backups.asked).toEqual([at]);
    expect(data().runs.find((r) => r.kind === 'copy').log).toBe(
      'From the backup taken on 2026-12-20 10:00:00 UTC, as it was on 2026-12-20 12:00:00 UTC.',
    );
  });

  it('says who has to be given a password again', async () => {
    await world();
    w.cluster.said.log = 'FLUI_COPY_NO_PASSWORD="app"';
    expect(await w.drive()).toBe(S.READY);
    expect(data().runs.find((r) => r.kind === 'copy').log).toMatch(
      /^From the backup taken on .* UTC\. Passwords are not copied: set one for "app"/,
    );
  });

  it('waits while another copy reads the same original', async () => {
    await world();
    w.busy.sources = true;
    for (let i = 0; i < 20; i++) {
      await w.executor.advance(INSTANCE);
      w.settleReleases();
    }
    expect(loads()).toEqual([]);
    w.busy.sources = false;
    expect(await w.drive()).toBe(S.READY);
  });

  it('says what it holds and since when', async () => {
    await world();
    await w.drive();
    const view = realDataView(w.instance.realData, data(), () => 'postgres');
    expect(view).toMatchObject({ state: 'ready', notAnonymized: false });
    expect(view.choices[0]).toEqual({
      component: 'postgres',
      use: 'copy',
      from: 'backup',
      artifactId: OLD,
      takenAt: '2026-12-20T10:00:00.000Z',
    });
  });

  it('is one load, and ends the same, wherever the worker dies', async () => {
    await world();
    const before = w.life.calls;
    expect(await w.drive()).toBe(S.READY);
    const total = w.life.calls;
    expect(total - before).toBeGreaterThan(50);
    for (let dieAt = before + 1; dieAt <= total; dieAt++) {
      expect([dieAt, await throughDeaths(world, dieAt)]).toEqual([
        dieAt,
        S.READY,
      ]);
      expect([dieAt, loads()]).toEqual([dieAt, [expect.any(String)]]);
      const first = did().findIndex((d) =>
        /^release (api|umami-umami)( |$)/.test(d),
      );
      expect(did().slice(first)).not.toContain('way in');
      expect(secrets()).toEqual([]);
    }
  });

  it.each([
    ['the load', 'FLUI_COPY', 'was not copied'],
    ['the check of a step', VERIFY, 'did not pass'],
  ])(
    'leaves nothing when %s fails, wherever the worker dies',
    async (_what, fails, why) => {
      const failing = async () => {
        await world();
        w.cluster.fails.set(fails, { exitCode: 1 });
      };
      await failing();
      const before = w.life.calls;
      expect(await w.drive()).toBe(S.FAILED);
      expect(w.instance.lastError).toContain(why);
      const total = w.life.calls;
      for (let dieAt = before + 1; dieAt <= total; dieAt++) {
        expect([dieAt, await throughDeaths(failing, dieAt)]).toEqual([
          dieAt,
          S.FAILED,
        ]);
        nothingLeft();
      }
    },
  );

  it('stops while it is loaded when whoever asked loses the right to the data', async () => {
    await world();
    await untilLoading();
    w.access.refuses.add('data:copy');
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('may not copy its data');
    nothingLeft();
  });

  it.each([
    ['may never be copied again', () => w.access.refuses.add('data:copy')],
    [
      'is gone',
      () => {
        w.tables.apps.find((app) => app.id === idOf('postgres')).deletedAt =
          new Date();
      },
    ],
  ])(
    'can start empty after it was given up, though its original %s',
    async (_what, happens) => {
      await world();
      await untilLoading();
      happens();
      expect(await w.drive()).toBe(S.FAILED);
      nothingLeft();
      const [given] = data().runs.filter((r) => r.kind === 'copy');
      expect(given).toMatchObject({ closed: true, state: 'failed' });
      await w.service.recreateData(USER, w.instance.projectId, INSTANCE);
      expect(await w.drive()).toBe(S.READY);
      expect(loads()).toHaveLength(1);
      expect(secrets()).toEqual([]);
    },
  );

  it('can start empty when a load that did not stop in time was given up as it was', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      await world();
      await untilLoading();
      const [job] = w.cluster.jobs();
      w.cluster.stuck.add(job.metadata.name);
      w.access.refuses.add('data:copy');
      for (let i = 0; i < 40 && w.instance.state !== S.FAILED; i++) {
        await w.executor.advance(INSTANCE);
        jest.setSystemTime(Date.now() + 60_000);
      }
      expect(w.instance.state).toBe(S.FAILED);
      expect(w.instance.lastError).toContain('may still be in this');
      w.cluster.stuck.clear();
      await w.service.recreateData(USER, w.instance.projectId, INSTANCE);
      expect(await w.drive()).toBe(S.READY);
      expect(loads()).toHaveLength(1);
      expect(secrets()).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('is not said to be removed while the load may still be writing', async () => {
    await world();
    await untilLoading();
    const [job] = w.cluster.jobs();
    w.cluster.stuck.add(job.metadata.name);
    w.access.refuses.add('data:copy');
    for (let i = 0; i < 5; i++) await w.executor.advance(INSTANCE);
    expect(did().filter((d) => d.startsWith('drop'))).toEqual([]);
    expect(w.instance.state).not.toBe(S.FAILED);
    w.cluster.stuck.clear();
    expect(await w.drive()).toBe(S.FAILED);
    nothingLeft();
  });

  it('is not begun again on what it holds when its backup is gone meanwhile', async () => {
    await world();
    await w.drive();
    const claims = () => did().filter((d) => d.startsWith('drop'));
    const dropped = claims().length;
    w.backups.kept[0].locations = [
      { destinationId: 'store', state: 'expired' },
    ];
    Object.assign(w.instance, {
      wantedGeneration: 2,
      state: S.REQUESTED,
      realData: { ...w.instance.realData, generation: 2 },
      dataWanted: { again: { generation: 2, from: 'real' } },
    });
    await w.drive();
    expect(w.instance.lastError).toContain('no longer in its storage');
    expect(claims()).toHaveLength(dropped);
  });
});

describe('what of a backup is seen before it is asked for', () => {
  const foresee = (databases: DataChoice[]) =>
    w.service
      .foreseeFromOriginal(USER, w.instance.projectId, INSTANCE, { databases })
      .then((r) => r.foreseen);
  const from = (component: string, more: object = {}): DataChoice => ({
    component,
    use: 'copy',
    from: 'backup',
    ...more,
  });
  const why = async (asked: Promise<unknown>): Promise<string> => {
    const e = await asked.then(
      () => null,
      (error) => error,
    );
    return JSON.stringify(e?.response ?? e?.message ?? null);
  };
  beforeEach(bare);

  it('is which one, the moment it is of, its size and room, and what else there is', async () => {
    const seen = await foresee([from('postgres')]);
    expect(seen.refused).toEqual([]);
    expect(seen.databases).toEqual([
      expect.objectContaining({
        name: 'postgres',
        bytes: 300 * 1024 ** 2,
        roomBytes: 10 * 1024 ** 3,
        backup: {
          artifactId: NEW,
          takenAt: '2026-12-21T10:00:00.000Z',
          dataAt: '2026-12-21T10:00:00.000Z',
        },
      }),
    ]);
    expect(seen.choices[0]).toMatchObject({
      artifactId: NEW,
      moments: false,
      backups: [
        { artifactId: NEW, takenAt: '2026-12-21T10:00:00.000Z' },
        { artifactId: OLD },
      ],
    });
    expect(codedWords(seen.noted).join('\n')).toContain(
      'the backup taken on 2026-12-21 10:00:00 UTC',
    );
    expect(codedWords(seen.noted).join('\n')).not.toContain(
      'is read in one go',
    );
  });

  it('starts the rest empty, and says so when now and then are put together', async () => {
    const [one, other] = [
      await foresee([from('postgres')]),
      await foresee([from('postgres'), { component: 'umami-db', use: 'copy' }]),
    ];
    expect(one.choices[1]).toMatchObject({ use: 'empty' });
    expect(one.startsEmpty).toContain('umami-db');
    expect(codedWords(one.noted).join('\n')).toMatch(
      /"umami-db" starts empty unless .* may not match it/,
    );
    expect(codedWords(other.noted).join('\n')).toContain(
      '"postgres" is as it was on 2026-12-21 10:00:00 UTC, "umami-db" is as it is now',
    );
    const both = await foresee([from('postgres'), from('umami-db')]);
    expect(codedWords(both.noted).join('\n')).toContain(
      'not all of one moment',
    );
  });

  it('is the last one before a moment, brought to it only where its engine can', async () => {
    const at = '2026-12-20T12:00:00Z';
    const seen = await foresee([from('postgres', { at })]);
    expect(seen.refused[0].reason).toContain('nothing in between');
    w.backups.moments = true;
    w.backups.until = '2026-12-22T00:00:00Z';
    const moved = await foresee([from('postgres', { at })]);
    expect(moved.refused).toEqual([]);
    expect(moved.databases[0].backup).toEqual({
      artifactId: OLD,
      takenAt: '2026-12-20T10:00:00.000Z',
      dataAt: '2026-12-20T12:00:00.000Z',
    });
    expect(codedWords(moved.noted).join('\n')).toMatch(
      /takes at least 300 MB on the disk/,
    );
    expect(codedWords(moved.noted).join('\n')).toContain('has to change them');
  });

  it('says when a size is only that of today, and refuses one that does not fit', async () => {
    w.backups.kept.push(
      backup(
        '0b0c0d0e-0000-4000-8000-000000000004',
        '2026-12-22T10:00:00Z',
        'postgres',
        null,
      ),
    );
    const guessed = await foresee([from('postgres')]);
    expect(guessed.refused).toEqual([]);
    expect(codedWords(guessed.noted).join('\n')).toContain(
      'what the original takes now',
    );
    w.backups.kept.push(
      backup(
        '0b0c0d0e-0000-4000-8000-000000000005',
        '2026-12-23T10:00:00Z',
        'postgres',
        { database: 'postgres-q1w2e3', tables: 1, bytes: 11 * 1024 ** 3 },
      ),
    );
    const big = await foresee([from('postgres')]);
    expect(big.refused[0].reason).toContain('needs a volume of at least');
  });

  const unmeasured = (day: number) =>
    backup(
      '0b0c0d0e-0000-4000-8000-000000000006',
      `2026-12-${day}T10:00:00Z`,
      'postgres',
      null,
    );
  const ofVersion = (engineVersion: string) => ({
    ...backup('0b0c0d0e-0000-4000-8000-000000000007', '2026-12-23T10:00:00Z'),
    engineVersion,
  });
  const askFor = (artifactId: string, more: object = {}) =>
    w.service.recreateFromOriginal(USER, w.instance.projectId, INSTANCE, {
      confirm: 'Shop',
      databases: [
        from('postgres', { artifactId }),
        { component: 'umami-db', use: 'empty' },
      ],
      ...more,
    });

  it('is refused when what the original takes now does not fit, and nothing says that it was less', async () => {
    w.backups.kept.push(unmeasured(23));
    w.cluster.original.says = w.cluster.original.says.replace(
      /BYTES=\d+/,
      `BYTES=${11 * 1024 ** 3}`,
    );
    const seen = await foresee([from('postgres')]);
    expect(seen.refused[0].reason).toMatch(
      /does not say how much it holds.* 11\.0 GB.* needs a volume of at least/,
    );
  });

  it('is taken without knowing whether it fits only by who says so, and is told what goes first', async () => {
    await w.drive();
    w.backups.kept.push(unmeasured(23));
    w.cluster.original.down.add(idOf('postgres'));
    const seen = await foresee([from('postgres')]);
    expect(seen.refused).toEqual([]);
    expect(seen.uncheckedBackups).toEqual(['postgres']);
    expect(codedWords(seen.noted).join('\n')).toMatch(
      /"postgres": .*nobody can tell whether it fits.*what is in this copy now is removed first, and does not come back/,
    );
    const replaced = seen.noted.filter((n) => n.code === 'data_replaced');
    expect(replaced).toHaveLength(2);
    expect(replaced[1].message).toContain('What is in "umami-db" of this');
    const { artifactId } = seen.choices[0];
    expect(await why(askFor(artifactId))).toMatch(
      /cannot be told before it is loaded.*say on purpose/,
    );
    await askFor(artifactId, { uncheckedBackups: true });
    expect(w.instance.realData.uncheckedBackups).toBe(true);
    expect(await w.drive()).toBe(S.READY);
    const job = w.cluster.made.find(
      (o) => o.kind === 'Job' && o.metadata.name.startsWith('flui-copy-'),
    );
    const { env } = job.spec.template.spec.containers[0];
    expect(env).toContainEqual({ name: 'FLUI_BYTES', value: '' });
  });

  it('says of a new copy that nothing in it goes, and what may be left without data', async () => {
    w.backups.kept.push(unmeasured(23));
    w.cluster.original.down.add(idOf('postgres'));
    const { noted } = await w.realData.foresee(
      USER,
      {
        snapshot: w.copies.unseal(w.instance.snapshotSealed),
        versions: [],
        projectId: w.instance.projectId,
        clusterId: 'c1',
      },
      { databases: [from('postgres')] },
    );
    const codes = noted.map((n) => n.code);
    expect(codes).toContain('unchecked_backup');
    expect(codes).not.toContain('data_replaced');
  });

  it.each([
    ['empty_backup', { tables: 0 }, 'held no tables'],
    ['left_out', { leftOut: ['old'] }, 'Not included: old.'],
  ])('says it of a backup that is not all: %s', async (code, of, words) => {
    const contents = {
      database: 'postgres-q1w2e3',
      tables: 9,
      bytes: 9,
      ...of,
    };
    w.backups.kept.push(
      backup(
        '0b0c0d0e-0000-4000-8000-000000000008',
        '2026-12-24T10:00:00Z',
        'postgres',
        contents,
      ),
    );
    expect((await foresee([from('postgres')])).noted).toContainEqual({
      code,
      message: expect.stringContaining(words),
    });
  });

  it('needs no such word when its size is known', async () => {
    const { uncheckedBackups, noted } = await foresee([from('postgres')]);
    expect(uncheckedBackups).toEqual([]);
    expect(noted).toContainEqual({
      code: 'data_replaced',
      message: expect.stringContaining('What is in "postgres", "umami-db"'),
    });
  });

  it('is refused by a copy that runs an older version', async () => {
    w.backups.kept.push(ofVersion('18.1'));
    const seen = await foresee([from('postgres')]);
    expect(seen.refused[0].reason).toMatch(
      /taken from version 18 .* runs version 17/,
    );
  });

  it.each([
    ['runs an older version by then', { engineVersion: '18.1' }, 'version 18'],
    [
      'has no room for it by then',
      {
        manifestSummary: {
          contents: { database: 'x', tables: 1, bytes: 11 * 1024 ** 3 },
        },
      },
      'needs a volume of at least',
    ],
  ])('takes nothing away when it %s', async (_what, changed, reason) => {
    await w.drive();
    await askFor(NEW);
    const { manifestSummary } = w.backups.kept[1];
    Object.assign(w.backups.kept[1], changed, {
      manifestSummary: { ...manifestSummary, ...changed['manifestSummary'] },
    });
    const dropped = did().filter((d) => d.startsWith('drop')).length;
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain(reason);
    expect(did().filter((d) => d.startsWith('drop'))).toHaveLength(dropped);
    expect(loads()).toEqual([]);
  });

  it.each([
    [
      'of another database',
      () => from('postgres', { artifactId: OF_UMAMI }),
      'no such backup of this database',
    ],
    [
      'gone from its storage',
      () => {
        w.backups.kept[1].locations[0].state = 'expired';
        return from('postgres', { artifactId: NEW });
      },
      'no longer in its storage',
    ],
  ])('is refused when it is %s', async (_what, asked, reason) => {
    const seen = await foresee([asked()]);
    expect(seen.refused[0].reason).toContain(reason);
  });

  it('names the backups only of what whoever asks may copy', async () => {
    w.access.refuses.add('data:copy umami-db');
    const seen = await foresee([
      from('postgres'),
      { component: 'umami-db', use: 'empty' },
    ]);
    const of = (name: string) =>
      seen.choices.find((c) => c.component === name).backups;
    expect(of('postgres')).toHaveLength(2);
    expect(of('umami-db')).toEqual([]);
    expect(JSON.stringify(seen)).not.toContain(OF_UMAMI);
  });

  it('says that there is none only to whoever may copy it', async () => {
    const ofUmami = async () => {
      const { choices } = await foresee([
        from('postgres'),
        { component: 'umami-db', use: 'empty' },
      ]);
      const { backups, noBackups, newBackup } = choices.find(
        (c) => c.component === 'umami-db',
      );
      return { backups: backups.length, noBackups, newBackup };
    };
    expect((await ofUmami()).noBackups).toBeUndefined();
    w.access.refuses.add('data:copy umami-db');
    const refused = await ofUmami();
    expect(refused).toMatchObject({
      backups: 0,
      noBackups: { code: 'not_allowed' },
      newBackup: { possible: false, code: 'not_allowed' },
    });
    w.backups.kept = w.backups.kept.filter((a) => a.id !== OF_UMAMI);
    w.protection.policies[0].scopeSelector.applicationIds = [idOf('umami-db')];
    expect(await ofUmami()).toEqual(refused);
    w.access.refuses.clear();
    expect(await ofUmami()).toMatchObject({
      backups: 0,
      noBackups: { code: 'none' },
      newBackup: { possible: true },
    });
  });

  it('is the one that is shown when the time it was taken is asked for, and says of each whether it can be moved', async () => {
    w.backups.moments = true;
    w.backups.until = '2026-12-22T00:00:00Z';
    w.backups.kept[1].createdAt = new Date('2026-12-21T10:00:00.250Z');
    const at = '2026-12-21T10:00:00.250Z';
    const seen = await foresee([from('postgres', { at })]);
    expect(seen.choices[0]).toMatchObject({
      artifactId: NEW,
      moments: true,
      backups: [
        { artifactId: NEW, takenAt: at, moments: true },
        { artifactId: OLD, moments: true },
      ],
    });
    expect(codedWords(seen.noted).join('\n')).toContain(
      '2026-12-21 10:00:00.250 UTC',
    );
  });

  it('is never one that is offered and then refused', async () => {
    w.backups.kept[1].manifestSummary = {};
    w.backups.kept[1].applicationId = idOf('postgres');
    const seen = await foresee([from('postgres')]);
    expect(seen.choices[0].backups.map((b) => b.artifactId)).toEqual([OLD]);
    expect(seen.choices[0].artifactId).toBe(OLD);
  });

  it.each([
    [
      { from: 'backup', at: '2026-02-30T10:00:00Z' },
      'is not a moment Flui can read',
    ],
    [{ from: 'backup', use: 'empty' }, 'comes from nowhere'],
    [{ artifactId: OLD }, 'Say `from: backup`'],
    [{ from: 'backup', at: '2026-12-20T10:00:00' }, 'with its zone'],
    [{ from: 'elsewhere' }, 'live or backup'],
  ])('is refused as %j', async (more, reason) => {
    const asked = { component: 'postgres', use: 'copy', ...more } as DataChoice;
    expect(await why(foresee([asked]))).toContain(reason);
  });

  it('is taken only as it was shown, and recorded as that', async () => {
    const ask = (more: object) =>
      w.service.recreateFromOriginal(USER, w.instance.projectId, INSTANCE, {
        confirm: 'Shop',
        withoutAnonymization: true,
        databases: [
          from('postgres', more),
          { component: 'umami-db', use: 'empty' },
        ],
      });
    await w.drive();
    expect(await why(ask({}))).toContain('not said which backup');
    await ask({ artifactId: OLD });
    expect(w.instance.realData.databases).toEqual([
      {
        component: 'postgres',
        use: 'copy',
        from: 'backup',
        artifactId: OLD,
        destinationId: 'store',
        takenAt: '2026-12-20T10:00:00.000Z',
      },
      { component: 'umami-db', use: 'empty' },
    ]);
    expect(await w.drive()).toBe(S.READY);
    expect(loads()).toHaveLength(1);
  });

  it('is not taken on what the original takes now, which may be less than it holds', async () => {
    await w.drive();
    w.backups.kept.push(unmeasured(23));
    const seen = await foresee([from('postgres')]);
    expect(seen.refused).toEqual([]);
    expect(seen.databases[0].bytes).toBe(300 * 1024 ** 2);
    expect(seen.uncheckedBackups).toEqual(['postgres']);
    const { artifactId } = seen.choices[0];
    expect(
      await why(askFor(artifactId, { withoutAnonymization: true })),
    ).toMatch(/cannot be told before it is loaded/);
  });

  const rowsOf = (name: string) =>
    w.tables.apps.filter((a) => a.componentName === name || a.name === name);
  /** Signed in to by the account of the application alone, unless `root`. */
  const onMariadb = (root = false) => {
    for (const app of rowsOf('postgres')) {
      app.labels = { ...app.labels, 'flui.cloud/db-engine': 'mariadb' };
      app.imageRef = 'mariadb:11.4';
      app.env = [
        { name: 'MARIADB_USER', value: 'shop' },
        { name: 'MARIADB_PASSWORD', value: 'pw' },
        { name: 'MARIADB_DATABASE', value: 'postgres-q1w2e3' },
        ...(root ? [{ name: 'MARIADB_ROOT_PASSWORD', value: 'pw' }] : []),
      ] as never;
    }
    w.cluster.original.says = w.cluster.original.says.replace('=17', '=11');
    for (const kept of w.backups.kept) {
      if (kept.manifestSummary.applicationId === idOf('postgres')) {
        Object.assign(kept, { engine: 'mariadb-dump', engineVersion: '11.4' });
      }
    }
  };

  it('is refused by a MariaDB that could not be asked how much is loaded', async () => {
    await w.drive();
    w.backups.kept.push(unmeasured(23));
    onMariadb();
    const seen = await foresee([from('postgres')]);
    expect(seen.refused[0]?.reason).toContain('MARIADB_ROOT_PASSWORD');
    expect(seen.uncheckedBackups).toEqual([]);
    const measured = await foresee([from('postgres', { artifactId: NEW })]);
    expect(measured.refused).toEqual([]);
    onMariadb(true);
    expect(await foresee([from('postgres')])).toMatchObject({
      refused: [],
      uncheckedBackups: ['postgres'],
    });
  });

  it('takes nothing away from a MariaDB when its size is not known by then', async () => {
    await w.drive();
    onMariadb();
    await askFor(NEW, { withoutAnonymization: true });
    delete w.backups.kept[1].manifestSummary.contents;
    const dropped = did().filter((d) => d.startsWith('drop')).length;
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('MARIADB_ROOT_PASSWORD');
    expect(did().filter((d) => d.startsWith('drop'))).toHaveLength(dropped);
  });

  /** An image of a team's own, whose tag says nothing of the server in it. */
  const onOwnImage = () => {
    for (const app of rowsOf('postgres')) {
      app.labels = { ...app.labels, 'flui.cloud/db-engine': 'postgres' };
      app.imageRef = 'registry.test/team/data:42';
    }
  };

  it('is compared with the version the original says when its image does not', async () => {
    await w.drive();
    onOwnImage();
    w.backups.moments = true;
    w.backups.kept.push(ofVersion('16.4'));
    const seen = await foresee([from('postgres')]);
    expect(seen.refused[0]?.reason).toMatch(
      /taken from version 16 .* runs version 17/,
    );
    w.cluster.original.down.add(idOf('postgres'));
    expect(await foresee([from('postgres')])).toMatchObject({
      refused: [],
      uncheckedBackups: ['postgres'],
    });
  });

  it('takes nothing away when the original runs another version by then, which only it says', async () => {
    await w.drive();
    onOwnImage();
    w.backups.moments = true;
    await askFor(NEW);
    w.cluster.original.says = w.cluster.original.says.replace('=17', '=18');
    const dropped = did().filter((d) => d.startsWith('drop')).length;
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(/version 17 .* version 18/);
    expect(did().filter((d) => d.startsWith('drop'))).toHaveLength(dropped);
  });

  it.each([
    ['its size', () => delete w.backups.kept[1].manifestSummary.contents],
    [
      'the version it goes into',
      () => w.cluster.original.down.add(idOf('postgres')),
    ],
  ])(
    'takes nothing away when nobody knows %s by then, and nobody was asked about that',
    async (_what, change) => {
      await w.drive();
      onOwnImage();
      await askFor(NEW, { withoutAnonymization: true });
      change();
      const dropped = did().filter((d) => d.startsWith('drop')).length;
      expect(await w.drive()).toBe(S.FAILED);
      expect(w.instance.lastError).toContain('can no longer be told');
      expect(did().filter((d) => d.startsWith('drop'))).toHaveLength(dropped);
    },
  );

  it('is known by nothing but what a choice is made of', async () => {
    const extra = {
      takenAt: '2020-01-01T00:00:00Z',
      destinationId: 'elsewhere',
      because: 'somebody wrote this',
      holds: 'secrets',
    };
    await w.drive();
    const databases = [
      { component: 'postgres', use: 'copy', ...extra },
      { component: 'umami-db', use: 'empty', ...extra },
    ] as never;
    const seen = await foresee(databases);
    expect(JSON.stringify(seen)).not.toContain('somebody wrote this');
    await w.service.recreateFromOriginal(USER, w.instance.projectId, INSTANCE, {
      confirm: 'Shop',
      databases,
    });
    expect(w.instance.realData.databases).toEqual([
      { component: 'postgres', use: 'copy' },
      { component: 'umami-db', use: 'empty' },
    ]);
  });

  it.each([
    [{ from: 'backup', at: '' }, 'is not a moment Flui can read'],
    [{ from: 'backup', artifactId: '' }, 'does not say which backup'],
    [{ at: '' }, 'Say `from: backup`'],
    [{ artifactId: '' }, 'Say `from: backup`'],
    [{ from: '' }, 'live or backup'],
  ])('is not guessed from %j', async (more, reason) => {
    const asked = { component: 'postgres', use: 'copy', ...more } as DataChoice;
    expect(await why(foresee([asked]))).toContain(reason);
  });
});

it('is named to whoever approves it', () => {
  expect(
    chosenDataClause({
      databases: [
        {
          component: 'db',
          use: 'copy',
          from: 'backup',
          artifactId: OLD,
          at: '2026-12-20T10:00:00Z',
        },
        { component: 'cache', use: 'empty' },
      ],
    }),
  ).toBe(
    `copying the data of "db" from its backup "${OLD}" as it was at "2026-12-20T10:00:00Z", with "cache" empty`,
  );
});

it('is named with when it was taken, as Flui knows it', () => {
  const said = (takenAt?: string | null) =>
    chosenDataClause({
      databases: [
        {
          component: 'db',
          use: 'copy',
          from: 'backup',
          artifactId: OLD,
          takenAt,
        },
      ],
    });
  expect(said('2026-12-20T10:00:00.000Z')).toBe(
    `copying the data of "db" from its backup "${OLD}" of 2026-12-20 10:00:00 UTC`,
  );
  expect(said(null)).toBe(
    `copying the data of "db" from its backup "${OLD}", which Flui does not know`,
  );
});
