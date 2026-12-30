jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { isUnfinishedLastBackup } from '../../backups/utils/last-backup.util';
import { DB, Died, SQL, lastBackupWorld } from '../testing/last-backup-world';
import { TRY_ENDS_MS } from './last-backup.core';

const NOW = new Date('2026-12-28T10:00:00Z');
const MINUTE = 60_000;
const later = (ms: number) => jest.setSystemTime(Date.now() + ms);

beforeEach(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'queueMicrotask'],
  });
});
afterEach(() => jest.useRealTimers());

type World = ReturnType<typeof lastBackupWorld>;

/** Nothing that ran for it is left, and the keys least of all. */
const cleanOf = ({ cluster }: World) =>
  expect(
    [...cluster.objects.values()].filter(
      (o) =>
        ['Namespace', 'Job', 'Secret', 'NetworkPolicy'].includes(o.kind) &&
        !o.metadata.deletionTimestamp,
    ),
  ).toEqual([]);

const finished = ({ artifacts, locations }: World) =>
  artifacts.rows.filter(
    (a) =>
      !isUnfinishedLastBackup({
        ...a,
        locations: locations.rows.filter((l) => l.artifactId === a.id),
      }),
  );

describe('the last backup of an instance', () => {
  it('holds its removal until each database is in the storage, and leaves nothing behind', async () => {
    const w = lastBackupWorld();
    expect(await w.pass()).toEqual({
      reason: 'The last backup of "db" is being made.',
      blocked: false,
    });
    expect(w.cluster.jobs()).toHaveLength(1);
    expect(await w.pass()).toMatchObject({ blocked: false });
    expect(finished(w)).toHaveLength(0);
    expect(await w.drive()).toBeNull();
    expect(w.stored.size).toBe(2);
    expect(finished(w).map((a) => [a.applicationId, a.engine])).toEqual([
      [DB, 'postgres-dump'],
      [SQL, 'mariadb-dump'],
    ]);
    expect(finished(w)[0]).toMatchObject({
      sizeBytes: '2048',
      manifestSummary: {
        lastBackup: { instanceId: w.instance.id, stack: 'Shop' },
        source: { image: 'hostile:1' },
        contents: { database: 'shop', tables: 12 },
      },
    });
    cleanOf(w);
    expect(w.seen()).toMatchObject({ over: true });
    expect(await w.pass()).toBeNull();
    expect(w.cluster.made.filter((o) => o.kind === 'Job')).toHaveLength(2);
  });

  it('is not made again of one that is being removed after it', async () => {
    const w = lastBackupWorld();
    expect(await w.drive()).toBeNull();
    const jobs = w.cluster.made.length;
    const asked = w.instance.dataWanted.lastBackup;
    w.instance.dataWanted = {
      lastBackup: { ...asked, at: 'again', cannot: 'It is being removed.' },
    } as never;
    expect(await w.pass()).toBeNull();
    expect(w.cluster.made).toHaveLength(jobs);
  });

  it('is one job in a space of its own, where only the one that stores has the keys', async () => {
    const w = lastBackupWorld();
    await w.pass();
    const [job] = w.cluster.jobs();
    const { initContainers, containers, volumes } = job.spec.template.spec;
    expect(job.metadata.namespace).toMatch(/^flui-copy-[0-9a-f]{10}$/);
    expect(initContainers[0]).toMatchObject({
      name: 'dump',
      image: 'postgres:17',
    });
    const said = JSON.stringify(initContainers);
    expect(said).not.toMatch(/FLUI_REMOTE|FLUI_STORAGE_KEY|secretKeyRef/);
    expect(JSON.stringify(containers)).not.toMatch(/FLUI_DB_|password/);
    const read = volumes.find((v: { name: string }) => v.name === 'reads');
    expect(read.secret.items.map((i: { key: string }) => i.key)).toEqual([
      'dump',
      'password',
    ]);
    expect(JSON.stringify(job)).not.toMatch(/pg-secret|storage-key/);
    expect(JSON.stringify([w.seen(), w.artifacts.rows])).not.toMatch(
      /pg-secret|storage-key/,
    );
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'is one backup of each, whenever Flui stops in between (%i)',
    async (seed) => {
      let state = seed * 7919;
      const next = (n: number) => {
        state = (state * 48271) % 2147483647;
        return state % n;
      };
      const w = lastBackupWorld();
      let deaths = 0;
      let waits: unknown = true;
      for (let turn = 0; turn < 400 && waits; turn++) {
        const mayDie = deaths < 60;
        Object.assign(w.life, {
          dead: false,
          calls: 0,
          dieAt: mayDie ? 1 + next(40) : 0,
        });
        w.life.silent = mayDie && next(6) === 0;
        w.storage.away = mayDie && next(6) === 0;
        try {
          waits = await w.pass();
        } catch (error) {
          if (error instanceof Died) deaths += 1;
          waits = true;
        }
        if (!waits) {
          expect(w.stored.size).toBe(2);
          expect(finished(w)).toHaveLength(2);
        }
        expect(w.artifacts.rows.length).toBeLessThanOrEqual(2);
        expect(w.runs.rows.length).toBeLessThanOrEqual(2);
        expect(w.cluster.jobs().length).toBeLessThanOrEqual(1);
        // Whatever the storage has is written down.
        for (const key of w.stored) {
          const refs = w.artifacts.rows.map((a) => a.engineRef);
          expect(refs.some((ref) => key.includes(ref))).toBe(true);
        }
        w.life.silent = false;
        if (next(2)) w.settle();
      }
      expect(waits).toBeNull();
      expect(deaths).toBeGreaterThan(10);
      expect(w.stored.size).toBe(2);
      cleanOf(w);
    },
  );
});

describe('one that cannot be made', () => {
  it('is tried three times with pauses, then waits for a person', async () => {
    const w = lastBackupWorld();
    w.cluster.fails.set('a copy', { exitCode: 1 });
    w.dumped.store = '';
    w.dumped.log = 'pg_dump: error: connection to server failed';
    const once = async () => {
      await w.pass();
      w.settle();
      return w.pass();
    };
    expect(await once()).toEqual({
      reason: expect.stringMatching(
        /tried again\. The database did not answer/,
      ),
      blocked: false,
    });
    cleanOf(w);
    // Not before its time.
    await w.pass();
    expect(w.cluster.jobs()).toHaveLength(0);
    later(2 * MINUTE);
    await w.pass();
    await once();
    later(10 * MINUTE);
    await w.pass();
    const waits = await once();
    expect(waits).toEqual({
      reason:
        'The last backup of "db" could not be made after 3 tries. The database did not answer.',
      blocked: true,
    });
    const made = w.cluster.made.length;
    later(60 * MINUTE);
    expect(await w.pass()).toEqual(waits);
    expect(w.cluster.made).toHaveLength(made);
    expect(w.artifacts.rows).toHaveLength(1);
    expect(finished(w)).toEqual([]);
    cleanOf(w);

    // Somebody asks again: the same records, from the beginning.
    w.cluster.fails.clear();
    Object.assign(w.dumped, lastBackupWorld().dumped);
    w.ask(w.another());
    expect(await w.drive()).toBeNull();
    expect(w.artifacts.rows).toHaveLength(2);
    expect(finished(w)).toHaveLength(2);
  });

  it('is not tried again when another try would end the same', async () => {
    const w = lastBackupWorld();
    w.cluster.fails.set('a copy', { exitCode: 3 });
    w.dumped.log = 'FLUI_COPY_REFUSED=big';
    w.dumped.store = '';
    expect(await w.drive()).toEqual({
      reason: expect.stringContaining('more than Flui stores'),
      blocked: true,
    });
    expect(w.cluster.made.filter((o) => o.kind === 'Job')).toHaveLength(1);
  });

  it('is not believed when the storage does not have it', async () => {
    const w = lastBackupWorld();
    await w.pass();
    w.settle();
    w.stored.clear();
    expect(await w.pass()).toMatchObject({
      reason: expect.stringContaining('The backup is not in its storage.'),
      blocked: false,
    });
    expect(finished(w)).toEqual([]);
  });

  it('is not believed when what stored it does not say so', async () => {
    const w = lastBackupWorld();
    await w.pass();
    w.settle();
    w.dumped.store = 'FLUI_COPY_BYTES=2048';
    expect(await w.pass()).toMatchObject({
      reason: expect.stringContaining('did not say that it did'),
    });
  });

  it('does not go on for ever in a database that never ends', async () => {
    const w = lastBackupWorld();
    await w.pass();
    later(TRY_ENDS_MS + 1);
    expect(await w.pass()).toMatchObject({
      reason: expect.stringContaining('It was not over in time.'),
      blocked: false,
    });
    cleanOf(w);
  });

  it.each<[string, (w: World) => void, RegExp]>([
    [
      'data of the original came into it',
      (w) =>
        Object.assign(w.instance, {
          realData: { generation: 1 },
        }),
      /not anonymized/,
    ],
    [
      'it was given a key of the original',
      (w) =>
        Object.assign(w.instance, {
          origin: { via: 'cli', carriesKeys: true },
        }),
      /a key of the original/,
    ],
    [
      'whoever asked may not back the original up any more',
      (w) => (w.may.backUp = false),
      /may not have the original backed up/,
    ],
    [
      'the original is gone',
      (w) =>
        (w.applications.rows.find((a) => a.id === 'original-db').deletedAt =
          NOW),
      /no longer there/,
    ],
    [
      'the storage was removed',
      (w) => w.places.rows.splice(0, 1),
      /was removed/,
    ],
  ])('stops for a person when %s', async (_, change, why) => {
    const w = lastBackupWorld();
    change(w);
    expect(await w.drive()).toEqual({
      reason: expect.stringMatching(why),
      blocked: true,
    });
    expect(w.stored.size).toBe(0);
    expect(w.cluster.made).toEqual([]);
  });

  it('keeps the same try while the cluster does not answer', async () => {
    const w = lastBackupWorld();
    await w.pass();
    w.life.silent = true;
    await expect(w.pass()).rejects.toThrow('ETIMEDOUT');
    w.life.silent = false;
    expect(await w.drive()).toBeNull();
    expect(w.cluster.made.filter((o) => o.kind === 'Job')).toHaveLength(2);
  });
});

describe('what a person decides meanwhile', () => {
  it('without one: what runs is stopped, what is finished stays, and nothing waits', async () => {
    const w = lastBackupWorld();
    await w.pass();
    w.settle();
    await w.pass();
    expect(finished(w)).toHaveLength(1);
    expect(w.cluster.jobs()).toHaveLength(1);
    w.ask({ at: 'later', without: null });
    expect(await w.drive()).toBeNull();
    cleanOf(w);
    expect(finished(w)).toHaveLength(1);
    expect(w.seen()).toMatchObject({ over: true });
    // What it left goes with the next round of what deletes old ones.
    const [, second] = w.artifacts.rows;
    expect(second.expiresAt).toEqual(NOW);
    expect(w.runs.rows).toHaveLength(1);
  });

  it('asked again: what still ran is stopped before anything begins, on the same records', async () => {
    const w = lastBackupWorld();
    await w.pass();
    const [first] = w.cluster.jobs();
    w.cluster.stuck.add(first.metadata.name);
    w.ask(w.another());
    expect(await w.pass()).toMatchObject({
      reason: expect.stringContaining('being cleared away'),
    });
    expect(w.cluster.jobs()).toEqual([first]);
    w.cluster.stuck.clear();
    w.cluster.objects.delete(`Job/${first.metadata.name}`);
    expect(await w.drive()).toBeNull();
    expect(w.artifacts.rows).toHaveLength(2);
  });

  it.each<[string, (w: World) => Promise<unknown>]>([
    [
      'without one',
      (w) => {
        w.ask({ at: 'later', without: null });
        w.cluster.stuck.clear();
        return w.drive();
      },
    ],
    [
      'nothing, and its cluster is gone',
      (w) =>
        w.pass({ clusterGone: true, cluster: { kubeconfigEncrypted: '' } }),
    ],
  ])(
    '%s: what the storage has already stays, though its job is still there',
    async (_, meanwhile) => {
      const w = lastBackupWorld();
      await w.pass();
      const [{ metadata }] = w.cluster.jobs();
      w.cluster.stuck.add(metadata.name);
      w.settle();
      expect(await w.pass()).toMatchObject({
        reason: expect.stringContaining('being cleared away'),
      });
      w.cluster.objects.delete(`Job/${metadata.name}`);
      await meanwhile(w);
      const [first] = finished(w);
      expect(first.applicationId).toBe(DB);
      expect(+first.expiresAt).toBeGreaterThan(+NOW);
    },
  );

  it.each(['without one', 'its cluster gone'])(
    'one that Flui stopped right after is not lost with it: %s',
    async (how) => {
      const isStored = (w: World) =>
        w.locations.rows.some((l) => l.state === 'available');
      let left = 0;
      for (let dieAt = 1; dieAt <= 60; dieAt++) {
        const w = lastBackupWorld();
        await w.pass();
        w.settle();
        Object.assign(w.life, { dieAt, calls: 0 });
        await w.pass().catch(() => undefined);
        const wasStored = isStored(w) && w.life.dead;
        Object.assign(w.life, { dead: false, dieAt: 0 });
        if (!wasStored) continue;
        left += w.seen().of[DB].bytes === undefined ? 1 : 0;
        if (how === 'without one') {
          w.ask({ at: 'later', without: null });
          await w.drive();
        } else {
          await w.pass({
            clusterGone: true,
            cluster: { kubeconfigEncrypted: '' },
          });
        }
        const [first] = finished(w);
        expect(first.applicationId).toBe(DB);
        expect(+first.expiresAt).toBeGreaterThan(+NOW);
      }
      expect(left).toBeGreaterThan(0);
    },
  );

  /** The first is stored, the second cannot be, and somebody asks again. */
  const askedAgain = async () => {
    const w = lastBackupWorld();
    await w.pass();
    w.settle();
    await w.pass();
    const [good] = finished(w);
    w.cluster.fails.set('a copy', { exitCode: 3 });
    const { store, log } = w.dumped;
    Object.assign(w.dumped, { log: 'FLUI_COPY_REFUSED=big', store: '' });
    expect(await w.drive()).toMatchObject({ blocked: true });
    w.cluster.fails.clear();
    Object.assign(w.dumped, { store, log });
    later(MINUTE);
    w.ask(w.another());
    return { w, good };
  };

  it('asked again: what was stored before stays until there is a newer one', async () => {
    const { w, good } = await askedAgain();
    await w.pass();
    expect(finished(w).map((a) => a.id)).toEqual([good.id]);
    expect(await w.drive()).toBeNull();
    const fresh = finished(w).filter((a) => a.expiresAt > new Date());
    expect(fresh.map((a) => a.applicationId)).toEqual([SQL, DB]);
    expect(fresh.map((a) => a.id)).not.toContain(good.id);
    const old = w.artifacts.rows.find((a) => a.id === good.id);
    expect(+old.expiresAt).toBeLessThanOrEqual(Date.now());
    expect(
      new Set(w.artifacts.rows.map((a) => a.applicationId + a.engineRef)).size,
    ).toBe(3);
  });

  it('asked again: what was stored before is still good when no newer one can be made', async () => {
    const { w, good } = await askedAgain();
    await w.pass();
    await w.pass({ clusterGone: true, cluster: { kubeconfigEncrypted: '' } });
    expect(finished(w).map((a) => a.id)).toEqual([good.id]);
    expect(+finished(w)[0].expiresAt).toBeGreaterThan(Date.now());
  });

  it('nothing when no backup was asked for, or Flui says why none can be made', async () => {
    const w = lastBackupWorld();
    w.instance.dataWanted = null;
    expect(await w.pass()).toBeNull();
    w.ask({ at: 'now', without: 'It never became ready.' });
    expect(await w.pass()).toBeNull();
    expect(w.seen()).toBeUndefined();
    w.ask({ ...w.another(), of: [], cannot: 'There is no storage.' });
    expect(await w.pass()).toEqual({
      reason: 'There is no storage.',
      blocked: true,
    });
    expect(w.cluster.made).toEqual([]);
  });

  it('nothing is waited for once its cluster is gone', async () => {
    const w = lastBackupWorld();
    await w.pass();
    expect(
      await w.pass({ clusterGone: true, cluster: { kubeconfigEncrypted: '' } }),
    ).toBeNull();
    expect(w.seen()).toMatchObject({ over: true });
  });
});

const NO_CLUSTER = {
  clusterGone: true,
  cluster: { kubeconfigEncrypted: '' },
};

/** What can still be restored of the first database: recorded, not over, and in the storage. */
const goodOf = (w: World) =>
  finished(w).filter(
    (a) =>
      a.applicationId === DB &&
      a.expiresAt > new Date() &&
      [...w.stored].some((key) => key.includes(a.engineRef)),
  );

/** Right after the storage has it, and before Flui wrote down on the instance that it does. */
const cutShort = async (how: 'died' | 'asked again') => {
  const w = lastBackupWorld();
  await w.pass();
  w.settle();
  const { update } = w.locations;
  w.locations.update = async (where, set) => {
    const answer = await update.call(w.locations, where, set);
    if (set.state !== 'available') return answer;
    w.locations.update = update;
    if (how === 'died') w.life.dead = true;
    else w.ask(w.another());
    return answer;
  };
  await expect(w.pass()).rejects.toThrow();
  w.life.dead = false;
  expect(w.seen().of[DB].bytes).toBeUndefined();
  expect(goodOf(w)).toHaveLength(1);
  return w;
};

describe('one that is stored, and Flui could not write down that it is', () => {
  const jobGone = (w: World) => {
    const [{ metadata }] = w.cluster.jobs();
    w.cluster.objects.delete(`Job/${metadata.name}`);
  };
  const without = (w: World) => w.ask({ at: 'later', without: null });
  const refused = (w: World) => (w.may.backUp = false);
  it.each<
    [
      string,
      Parameters<typeof cutShort>[0],
      (w: World) => unknown,
      (w: World) => unknown,
    ]
  >([
    [
      'somebody asked again meanwhile, and may not any more',
      'asked again',
      refused,
      (w) => w.drive(),
    ],
    [
      'somebody asks again, then without one',
      'died',
      (w) => w.ask(w.another()),
      async (w) => {
        await w.pass();
        without(w);
        await w.drive();
      },
    ],
    [
      'somebody asks again, then its cluster is gone',
      'died',
      (w) => w.ask(w.another()),
      async (w) => {
        await w.pass();
        await w.pass(NO_CLUSTER);
      },
    ],
    [
      'its database is no longer in the instance',
      'died',
      (w) =>
        (w.applications.rows.find((a) => a.id === DB).stackInstanceId = null),
      (w) => w.drive(),
    ],
    [
      'its job is gone, and whoever asked may not any more',
      'died',
      (w) => {
        jobGone(w);
        refused(w);
      },
      (w) => w.drive(),
    ],
    [
      'its job is gone, and Flui was off for longer than it may take',
      'died',
      (w) => {
        jobGone(w);
        later(TRY_ENDS_MS + MINUTE);
      },
      (w) => w.drive(),
    ],
  ])('is still good when %s', async (_, how, happens, goesOn) => {
    const w = await cutShort(how);
    const [{ id }] = goodOf(w);
    happens(w);
    await goesOn(w);
    expect(goodOf(w).map((a) => a.id)).toEqual([id]);
    expect(w.runs.rows.find((r) => r.id === goodOf(w)[0].backupJobId)).toEqual(
      expect.objectContaining({ status: 'completed', errorMessage: null }),
    );
  });

  it('is taken as it is, with what it holds, and not made again', async () => {
    const w = await cutShort('died');
    jobGone(w);
    await w.pass();
    expect(w.seen().of[DB]).toMatchObject({
      bytes: 2048,
      contents: { database: 'shop', tables: 12 },
    });
    expect(await w.drive()).toBeNull();
    expect(w.cluster.made.filter((o) => o.kind === 'Job')).toHaveLength(2);
    cleanOf(w);
  });

  it('gives way to the newer one that was asked for, once that is there', async () => {
    const w = await cutShort('asked again');
    const [{ id }] = goodOf(w);
    later(MINUTE);
    expect(await w.drive()).toBeNull();
    expect(goodOf(w)).toHaveLength(1);
    expect(goodOf(w)[0].id).not.toBe(id);
    cleanOf(w);
  });
});

it('asked for a third time, takes away the first before it is forgotten', async () => {
  const w = await cutShort('asked again');
  const [first] = goodOf(w);
  later(MINUTE);
  const { drop } = w.backups;
  w.backups.drop = async (backup, how) => {
    if (how?.evenIfStored) throw new Died();
    return drop.call(w.backups, backup, how);
  };
  await expect(w.drive()).rejects.toThrow(Died);
  w.backups.drop = drop;
  expect(w.seen().of[DB]).toMatchObject({
    bytes: 2048,
    earlier: { id: first.id },
  });
  const second = goodOf(w).find((a) => a.id !== first.id);
  later(MINUTE);
  w.ask(w.another());
  await w.pass();
  expect(goodOf(w).map((a) => a.id)).toEqual([second.id]);
  expect(await w.drive()).toBeNull();
  expect(goodOf(w)).toHaveLength(1);
  expect(goodOf(w)[0].id).not.toBe(second.id);
});

const mulberry32 = (seed: number) => {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

it('is never lost once stored, in any order of what may happen', async () => {
  const RUNS = Number(process.env.SEQUENCES ?? 300);
  const reached = { stored: 0, cut: 0, over: 0, two: 0 };
  for (let seed = 1; seed <= RUNS; seed++) {
    jest.setSystemTime(NOW);
    const random = mulberry32(seed);
    const below = (n: number) => Math.floor(random() * n);
    const w = lastBackupWorld();
    const history: string[] = [];
    let ends = false;
    let more = {};
    const happens: Record<string, () => void> = {
      pass: () => undefined,
      settle: () => w.settle(),
      'ask again': () => w.ask(w.another()),
      'ask again meanwhile': () => {
        const { update } = w.locations;
        w.locations.update = async (where, set) => {
          const answer = await update.call(w.locations, where, set);
          if (set.state === 'available') w.ask(w.another());
          return answer;
        };
      },
      without: () => w.ask({ at: `without ${seed}`, without: null }),
      'no right': () => (w.may.backUp = false),
      'right again': () => (w.may.backUp = true),
      'no database': () =>
        (w.applications.rows.find((a) => a.id === DB).stackInstanceId = null),
      'no job': () =>
        w.cluster
          .jobs()
          .forEach((j) => w.cluster.objects.delete(`Job/${j.metadata.name}`)),
      'its job stays': () =>
        w.cluster.jobs().forEach((j) => w.cluster.stuck.add(j.metadata.name)),
      'no cluster': () => (more = NO_CLUSTER),
      'a minute': () => later(MINUTE),
      'five hours': () => later(TRY_ENDS_MS + 60 * MINUTE),
      silent: () => (w.life.silent = true),
      'storage away': () => (w.storage.away = true),
    };
    const usual = ['pass', 'settle', 'settle', 'a minute'];
    const again = [...usual, 'ask again', 'ask again', 'its job stays'];
    // Half of them only ask again and again: one has to be stored after another.
    const names =
      seed % 2 ? again : [...usual, ...usual, ...Object.keys(happens)];
    const { update } = w.locations;
    let wasGood = false;
    for (let step = 0; step < 30 && !ends; step++) {
      const name = names[below(names.length)];
      const dieAt = below(3) ? 0 : 1 + below(45);
      if (!below(3)) {
        w.cluster.stuck.forEach((j) => w.cluster.objects.delete(`Job/${j}`));
        w.cluster.stuck.clear();
      }
      history.push(dieAt ? `${name}, dies at ${dieAt}` : name);
      happens[name]();
      Object.assign(w.life, { dead: false, calls: 0, dieAt });
      ends = await w.pass(more).then(
        (waits) => !waits,
        () => false,
      );
      const run = w.seen()?.of[DB];
      const good = goodOf(w).map((a) => a.id);
      const isGood = good.length > 0;
      if (good.length > 1) reached.two += 1;
      if (isGood && run?.bytes === undefined) reached.cut += 1;
      const told = `seed ${seed}: ${history.join('; ')}`;
      if (wasGood) expect([told, isGood]).toEqual([told, true]);
      // One that nothing names any more would stay until its own end.
      const named = [run?.id, run?.earlier?.id];
      const forgotten = good.filter((id) => !named.includes(id));
      expect([told, forgotten]).toEqual([told, []]);
      wasGood = isGood;
      Object.assign(w.life, { dead: false, dieAt: 0, silent: false });
      w.storage.away = false;
      w.locations.update = update;
    }
    if (wasGood) reached.stored += 1;
    if (ends) reached.over += 1;
  }
  expect(reached.stored).toBeGreaterThan(RUNS / 4);
  expect(reached.cut).toBeGreaterThan(RUNS / 20);
  expect(reached.over).toBeGreaterThan(RUNS / 4);
  expect(reached.two).toBeGreaterThan(RUNS / 20);
}, 120_000);
