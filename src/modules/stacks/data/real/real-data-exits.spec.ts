jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { claimNameForVolume } from '../../../applications/services/application-manifest-generator.service';
import {
  holdsOrAwaitsPeople,
  holdsPeople,
  isInside,
} from '../../core/real-data-held.core';
import { StackInstanceState as S } from '../../core/stack-instance-state.core';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../../testing/executor-world';
import { SECRETS, unseal } from '../../testing/stack-copy-world';
import { InstanceData, isGoing } from '../instance-data.core';
import { DataChoice, DataUse, realDataView } from './real-data.core';

const USER = { userId: REQUESTER } as never;
const CHECK = "like '%@acme.com'";
const FLUI_YAML = `apiVersion: flui.cloud/v1beta1
kind: Application
metadata:
  name: api
deploy:
  port: 3000
init:
`;
const ANONYMIZE = `  - name: anonymize
    sql: {service: db, file: db/anonymize.sql}
    on: [restored]
    anonymizes: true
    verify: {sql: "select count(*) from users where email ${CHECK}", expect: "0"}
`;
const CACHE = 'umami-db';
const REDIS = 'docker.io/library/redis:8-alpine';

let w: ExecutorWorld;
type Kind = 'clean' | 'checked' | 'people';
/** What is really on a volume of the original: put there by a copy, or written since by code that read it. */
interface Found {
  kind: Kind;
  copied: boolean;
}

const data = () => (w.instance as unknown as { data?: InstanceData }).data;
const nameOf = (id: string) => w.own().find((a) => a.id === id)?.componentName;
const appOf = (name: string) =>
  w.own().find((a) => a.componentName === name && !a.deletedAt);
const view = () => realDataView(w.instance.realData, data() ?? null, nameOf);
const stores = () => w.own().filter((a) => a.volumes?.length);
const claimOf = (app: ReturnType<typeof stores>[number]) =>
  claimNameForVolume(app, app.volumes[0]);
/** By the name of each volume, those that keep a save included. */
const found = (): Array<[string, Found]> =>
  [...w.cluster.contents].map(([claim, { has }]) => [
    claim,
    has.startsWith('{') ? JSON.parse(has) : { kind: 'clean', copied: false },
  ]);
const on = (claim: string): Found =>
  found().find(([name]) => name === claim)?.[1] ?? {
    kind: 'clean',
    copied: false,
  };
const nowHas = (claim: string, what: Found) =>
  (w.cluster.contents.get(claim).has = JSON.stringify(what));
const copied = () =>
  stores()
    .filter((app) => on(claimOf(app)).copied)
    .map((app) => app.componentName)
    .sort();
const RANK: Kind[] = ['clean', 'checked', 'people'];
const worst = (kinds: Kind[]): Kind =>
  RANK[Math.max(0, ...kinds.map((k) => RANK.indexOf(k)))];

const KEY = 'TWO_FACTOR_ENCRYPTION_KEY';
const hasKeyOfOriginal = () =>
  w.own().some(({ env }) => {
    const key = env?.find((e) => e.name === KEY)?.value;
    return !!key && unseal(key) === SECRETS.umamiTwoFactor;
  });

type Recorded = Parameters<Parameters<ExecutorWorld['recordOtherwise']>[0]>[0];
/** The application reads the Redis, with its PostgreSQL or without it, and keeps no files. */
const reading =
  (postgres: boolean) =>
  ({ components }: Recorded) => {
    const [api, cache, db] = ['api', CACHE, 'api-db'].map((name) =>
      components.find((c) => c.name === name),
    );
    Object.assign(api.configuration, { volumes: [] });
    const sample = api.variables.find((v) => v.linked);
    const linked = {
      app: cache.applicationId,
      key: 'POSTGRES_USER',
      after: '',
    };
    api.variables = [
      ...api.variables.filter(
        (v) => postgres || v.linked?.app !== db.applicationId,
      ),
      { ...sample, name: 'CACHE_USER', linked },
    ];
  };

/** An instance with an anonymized PostgreSQL, a Redis, and an application that keeps files. */
const world = async (
  steps = ANONYMIZE,
  change: (recorded: Recorded) => void = () => undefined,
  keyed = false,
) => {
  w = await executorWorld();
  Object.assign(w.cluster.files, {
    'flui.yaml': FLUI_YAML + steps,
    'db/seed.sql': 'INSERT INTO plans VALUES (1);',
    'db/anonymize.sql': 'UPDATE users SET email = id;',
  });
  const labels = { 'flui.cloud/db-engine': 'redis' };
  w.recordOtherwise(({ components }) => {
    const cache = components.find((c) => c.name === CACHE);
    cache.image.ref = REDIS;
    Object.assign(cache.configuration, { labels });
    const api = components.find((c) => c.name === 'api');
    Object.assign(api.configuration, {
      volumes: [{ name: 'files', mountPath: '/files', size: '1Gi' }],
    });
  });
  w.recordOtherwise(change);
  const row = w.tables.apps.find((a) => a.name === CACHE);
  Object.assign(row, { imageRef: REDIS, labels: { ...row.labels, ...labels } });
  w.cluster.original.says += '\nFLUI_COPY_NAME=redis\nFLUI_COPY_VERSION=8.12.0';
  Object.assign(w.instance, { realData: null, dataWanted: null });
  if (!keyed) return;
  w.sealAnswers({
    'umami-umami': {
      UMAMI_ADMIN_PASSWORD: { use: 'value', value: 'a new one' },
      [KEY]: { use: 'source' },
    },
  });
  Object.assign(w.instance, {
    realData: {
      by: REQUESTER,
      confirmation: 'Shop',
      at: new Date().toISOString(),
      generation: 1,
      databases: choice('copy'),
      withoutAnonymization: true,
      carriesKeys: true,
    },
    dataWanted: { again: { generation: 1, from: 'real' } },
  });
};

let released = 0;
/** What really happened to the volumes since the last look. What a save or its way back takes from one to another, the cluster itself follows. */
const follow = () => {
  for (const run of data()?.runs ?? []) {
    if (run.kind !== 'copy' || run.closed || !isGoing(run)) continue;
    const app = w.own().find((a) => a.id === run.component);
    const kind = app.componentName === CACHE ? 'people' : 'checked';
    nowHas(claimOf(app), { kind, copied: true });
  }
  const events = w.cluster.happened.slice(released);
  released = w.cluster.happened.length;
  if (!events.some((e) => /^(release|start) api( |$)/.test(e))) return;
  const there = stores().map(claimOf);
  const kind = worst(there.map((claim) => on(claim).kind));
  if (kind === 'clean') return;
  for (const claim of there) {
    if (w.cluster.contents.has(claim)) {
      nowHas(claim, { kind, copied: on(claim).copied });
    }
  }
};

/** What holds data of the original is recorded as such, and what is offered as saved is whole. */
const assertHonest = (path: string) => {
  const says = view();
  const { real, saved, restoring } = data() ?? {};
  const at = JSON.stringify({ path, found: found(), real, says });
  const wrong: string[] = [];
  const listed = says?.databases.map((d) => d.name) ?? [];
  for (const app of stores()) {
    const { kind, copied: isCopy } = on(claimOf(app));
    if (kind !== 'clean' && !isInside(data())) wrong.push(app.componentName);
    if (isCopy && !listed.includes(app.componentName)) {
      wrong.push(`${app.componentName} is not named`);
    }
  }
  const live = new Set(stores().map(claimOf));
  const kept = found().filter(([claim]) => !live.has(claim));
  if (kept.some(([, { kind }]) => kind !== 'clean') && !says?.saved) {
    wrong.push('saved');
  }
  if (found().some(([, { kind }]) => kind === 'people')) {
    if (!holdsPeople(data())) wrong.push('people');
  }
  for (const { kept: claim } of saved?.volumes ?? []) {
    if (!w.cluster.contents.get(claim)?.isWhole) wrong.push(`half ${claim}`);
  }
  if (w.instance.state === S.READY) {
    if (restoring?.length) wrong.push('ready before its data is back');
    if (stores().some((a) => !w.cluster.contents.get(claimOf(a))?.isWhole)) {
      wrong.push('ready on half of its data');
    }
  }
  if (
    hasKeyOfOriginal() &&
    !holdsOrAwaitsPeople(w.instance.realData, data() ?? null)
  ) {
    wrong.push(KEY);
  }
  expect([wrong, at]).toEqual([[], at]);
};

/** Set where time goes by, from one look to the next. */
let timed = false;
const drive = async (path: string): Promise<S> => {
  for (let i = 0; i < (timed ? 600 : 160); i++) {
    let outcome: { state: S; againInMs: number | null } | null = null;
    try {
      outcome = await w.executor.advance(INSTANCE);
    } catch {
      w.revive();
    }
    follow();
    assertHonest(path);
    if (outcome?.againInMs === null) return outcome.state;
    if (timed) jest.setSystemTime(Date.now() + (outcome?.againInMs ?? 0));
    w.settleReleases();
    follow();
  }
  throw new Error(`${path} never ended: ${w.cluster.happened.join(', ')}`);
};

const choice = (cache: DataUse): DataChoice[] => [
  { component: 'postgres', use: 'copy' },
  { component: CACHE, use: cache },
  ...keepingFiles().map(
    (component): DataChoice => ({ component, use: 'empty' }),
  ),
];
/** The parts with a volume Flui does not recognise, of which it has to be told too. */
const keepingFiles = () => {
  const labels: string[] = [];
  w.recordOtherwise(({ components }) => {
    const [api] = components.filter((c) => c.name === 'api');
    const { volumes } = api.configuration as { volumes?: object[] };
    if (volumes?.length) labels.push(api.label);
  });
  return labels;
};
const copy = (cache: DataUse) => () =>
  w.service.recreateFromOriginal(USER, ...at(), {
    confirm: 'Shop',
    withoutAnonymization: true,
    databases: choice(cache),
  });
const at = () => [w.instance.projectId, INSTANCE] as const;
const update = async () => {
  const { projectId, versions } = w.instance;
  await w.service.update(USER, projectId, INSTANCE, versions, {
    saveData: true,
  });
};

const DOES: Record<string, () => Promise<unknown>> = {
  'copy with Redis': copy('copy'),
  'copy without Redis': copy('empty'),
  'copy that fails': async () => {
    w.cluster.fails.set(CHECK, { exitCode: 1 });
    await copy('copy')();
  },
  save: update,
  'save that fails': async () => {
    w.cluster.fails.set('a save', { exitCode: 1 });
    await update();
  },
  'make empty': () => w.service.recreateData(USER, ...at()),
  'put back': () => w.service.restoreSavedData(USER, ...at()),
  'sleep and wake': async () => {
    await w.sleep.sleep(USER, ...at());
    await drive('sleep');
    await w.sleep.wake(USER, ...at());
  },
};
/** False when it may not be done then. */
const go = async (step: string, path: string): Promise<boolean> => {
  try {
    await DOES[step]();
  } catch (error) {
    if ((error as { response?: object }).response) return false;
    throw error;
  }
  await drive(path);
  w.cluster.fails.clear();
  return true;
};

/** How far it got: a step that may not be done then ends it. */
const walk = async (
  path: string[],
  ...made: Parameters<typeof world>
): Promise<number> => {
  released = 0;
  await world(...made);
  await drive('made');
  for (let done = 0; done < path.length; done++) {
    if (!(await go(path[done], path.slice(0, done + 1).join()))) return done;
  }
  return path.length;
};
describe('data of the original, whatever is done to an instance', () => {
  it('is on a volume that is said to hold it, or on none', async () => {
    const steps = Object.keys(DOES);
    const paths = steps.flatMap((a) =>
      steps.flatMap((b) => steps.map((c) => [a, b, c])),
    );
    let whole = 0;
    const cut = new Set<string>();
    for (const path of paths) {
      const starts = [path[0], path.slice(0, 2).join()];
      if (starts.some((s) => cut.has(s))) continue;
      const done = await walk(path);
      if (done === path.length) whole++;
      else cut.add(path.slice(0, done + 1).join());
    }
    expect(whole).toBeGreaterThan(200);
  }, 300_000);

  it('is declared for as long as an application has a key of the original', async () => {
    const steps = Object.keys(DOES);
    let whole = 0;
    for (const path of steps.flatMap((a) => steps.map((b) => [a, b]))) {
      if ((await walk(path, ANONYMIZE, undefined, true)) === path.length)
        whole++;
      expect(hasKeyOfOriginal()).toBe(true);
    }
    expect(whole).toBeGreaterThan(30);
  }, 300_000);

  it.each([
    [['copy without Redis', 'save', 'copy with Redis', 'put back']],
    [['copy with Redis', 'save', 'make empty', 'put back', 'put back']],
    [['copy with Redis', 'save', 'make empty', 'save', 'put back']],
    [['copy with Redis', 'save', 'make empty', 'save', 'save', 'make empty']],
    [['save', 'copy with Redis', 'save that fails', 'put back', 'save']],
    [['save', 'copy with Redis', 'sleep and wake', 'put back']],
    [['save', 'copy with Redis', 'copy that fails', 'put back']],
  ])('is so after %j too', async (path) => {
    expect(await walk(path)).toBe(path.length);
  });

  it.each([
    [['save', 'copy with Redis'], 'gone', []],
    [['copy without Redis', 'save', 'copy with Redis'], 'ready', ['api-db']],
    [['copy with Redis', 'save', 'make empty'], 'ready', ['api-db', CACHE]],
  ])(
    'is so wherever the worker dies while saved data takes its place, after %j',
    async (path, state, back) => {
      await walk(path);
      const before = w.life.calls;
      await go('put back', path.join());
      const total = w.life.calls - before;
      expect(total).toBeGreaterThan(20);
      for (let n = 1; n <= total; n += 2) {
        await walk(path);
        w.life.dieAt = w.life.calls + n;
        await DOES['put back']().catch(() => w.revive());
        if (w.instance.dataWanted?.again?.from !== 'saved') {
          await DOES['put back']();
        }
        expect([n, await drive(`put back, dead at ${n}`)]).toEqual([
          n,
          S.READY,
        ]);
        expect([n, view().state, copied()]).toEqual([n, state, back]);
      }
    },
    120_000,
  );
});

describe('putting saved data back in place of a copy', () => {
  it('brings back all of it, what was copied of a Redis included, and says what it is', async () => {
    await walk(['copy with Redis', 'save']);
    const { databases } = data().saved.real;
    for (const step of ['put back', 'make empty', 'put back']) {
      await go(step, 'then');
      if (step === 'make empty') {
        expect([copied(), view().state]).toEqual([[], 'saved']);
        continue;
      }
      expect(copied()).toEqual(['api-db', CACHE]);
      expect(on(claimOf(appOf(CACHE))).kind).toBe('people');
      expect(data().real).toMatchObject({ state: 'ready', databases });
      expect(view().notAnonymized).toBe(true);
    }
  });

  it('leaves nothing of a copy that came after it', async () => {
    await walk(['save', 'copy with Redis']);
    expect(copied()).toEqual(['api-db', CACHE]);
    await go('put back', 'then');
    expect(found().map(([, { kind }]) => kind)).toEqual(
      found().map(() => 'clean'),
    );
    expect(view()).toMatchObject({ state: 'gone', saved: false });
    expect(isInside(data())).toBe(false);
  });

  const SEED = `  - name: seed
    run: npm run migrate
    on: [empty]
`;
  it('prepares nothing anew: what its steps did was saved too', async () => {
    const times = (what: string) =>
      w.cluster.happened.filter((e) => e === what).length;
    await walk(['save', 'copy with Redis', 'put back'], SEED, reading(false));
    expect(times('step npm run migrate')).toBe(1);
  });

  it.each(['put back', 'make empty'])(
    'leaves stopped what somebody stopped and nothing has to start, to %s',
    async (step) => {
      const alone = (recorded: Recorded) => {
        reading(true)(recorded);
        if (step === 'put back') return;
        const api = recorded.components.find((c) => c.name === 'api');
        api.variables = api.variables.filter(
          (v) => !v.linked && v.name !== 'REPORTS_URL',
        );
      };
      const steps = step === 'put back' ? ANONYMIZE : SEED;
      await walk(['save', 'copy with Redis'], steps, alone);
      await w.management.stop(appOf('api').id);
      await go(step, 'then');
      expect(appOf('api')).toMatchObject({ replicas: 0, status: 'stopped' });
      expect(appOf('api-db')).toMatchObject({ replicas: 1, status: 'running' });
    },
  );

  it('waits for what somebody has just stopped, which may still be writing', async () => {
    await walk(['save', 'copy with Redis'], ANONYMIZE, reading(true));
    const { id } = appOf('api');
    await w.management.stop(id);
    const since = w.cluster.happened.length;
    const meanwhile: string[][] = [];
    const closing = {
      metadata: { deletionTimestamp: '2026-01-01' },
      get status() {
        meanwhile.push(w.cluster.happened.slice(since));
        if (meanwhile.length === 3) w.pods.delete(id);
        return { phase: 'Running' };
      },
    };
    w.pods.set(id, [closing]);
    await go('put back', 'then');
    expect(meanwhile).toHaveLength(3);
    expect(meanwhile.flat().filter((e) => !/^(stop|look) /.test(e))).toEqual(
      [],
    );
    expect(w.cluster.happened).toContainEqual(
      expect.stringMatching(/^restore /),
    );
    expect(appOf('api')).toMatchObject({ replicas: 0, status: 'stopped' });
  });

  it.each(['put back', 'make empty'])(
    'stops all of it to %s: what keeps data in memory has some of it too',
    async (step) => {
      await walk(['save', 'copy with Redis']);
      const since = w.cluster.happened.length;
      await go(step, 'then');
      const did = w.cluster.happened.slice(since);
      for (const { componentName } of w.own()) {
        expect(did).toContain(`stop ${componentName}`);
      }
    },
  );
});

describe('data of the original, when something of it never stops', () => {
  const closing = {
    metadata: { name: 'lost-1', deletionTimestamp: '2026-01-01' },
    spec: { nodeName: 'worker-2' },
    status: { phase: 'Running' },
  };
  const stays = (name: string) => {
    w.cluster.staying.set(appOf(name).id, [closing]);
    w.pods.set(appOf(name).id, [closing]);
  };
  const goes = () => {
    w.cluster.staying.clear();
    w.pods.clear();
  };
  beforeEach(() => {
    timed = true;
    jest.useFakeTimers({
      doNotFake: [
        'nextTick',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
  });
  afterEach(() => {
    timed = false;
    jest.useRealTimers();
  });

  const before = [
    ['copy with Redis'],
    ['copy with Redis', 'save'],
    ['save', 'copy with Redis'],
    ['copy without Redis', 'save', 'copy with Redis'],
  ];
  const steps = Object.keys(DOES).filter((s) => s !== 'sleep and wake');
  it.each(before.map((path) => [path]))(
    'is declared all the same after %j, and it ends each time',
    async (path) => {
      let stuck = 0;
      for (const step of steps) {
        await walk(path);
        expect(w.instance.state).toBe(S.READY);
        const inside = copied();
        const whole = structuredClone(data().saved);
        stays('api');
        const from = w.cluster.happened.length;
        if (!(await go(step, `${path.join()},${step} stuck`))) continue;
        stuck++;
        expect(w.instance.state).toBe(S.FAILED);
        expect(w.instance.lastError).toMatch(/"lost-1" is still closing/);
        const did = w.cluster.happened.slice(from);
        const gone = did.filter((d) => /^(drop|copy|restore)/.test(d));
        // What there is of a save that did not come about, and nothing else.
        expect(gone.filter((d) => !d.startsWith('drop flui-saved-'))).toEqual(
          [],
        );
        expect(data().saved).toEqual(whole);
        expect(copied()).toEqual(inside);
        goes();
        await w.service.retry(USER, ...at());
        // Called off, or saved at last: either way with the data that was there.
        expect(await drive(`${path.join()},${step} again`)).toBe(S.READY);
        expect(copied()).toEqual(inside);
      }
      expect(stuck).toBeGreaterThan(4);
    },
    120_000,
  );

  it('is never said to be gone while its volume is there', async () => {
    await walk([]);
    w.cluster.fails.set(CHECK, { exitCode: 1 });
    await copy('copy')();
    while (!copied().length) {
      const { againInMs } = await w.executor.advance(INSTANCE);
      follow();
      jest.setSystemTime(Date.now() + againInMs);
      w.settleReleases();
    }
    w.cluster.stuck.add(claimOf(appOf('api-db')));
    const from = Date.now();
    expect(await drive('stuck')).toBe(S.FAILED);
    expect((Date.now() - from) / 60_000).toBeLessThan(25);
    expect(w.instance.lastError).toMatch(
      /The copied data was not all gone after 20 minutes/,
    );
    expect(data().real.state).toBe('clearing');
    w.cluster.stuck.clear();
    await w.service.retry(USER, ...at());
    expect(await drive('gone at last')).toBe(S.FAILED);
    expect(data().real.state).toBe('cleared');
  });

  it('may still be there when it could not be cleared away', async () => {
    await walk([]);
    w.cluster.fails.set(CHECK, { exitCode: 1 });
    await copy('copy')();
    while (!copied().length) {
      const { againInMs } = await w.executor.advance(INSTANCE);
      follow();
      jest.setSystemTime(Date.now() + againInMs);
      w.settleReleases();
    }
    stays('api-db');
    const from = w.cluster.happened.length;
    expect(await drive('cleared')).toBe(S.FAILED);
    expect(data().real.state).toBe('clearing');
    expect(isInside(data())).toBe(true);
    expect(w.instance.lastError).toMatch(
      /"lost-1" is still closing.*may still be in this temporary instance/,
    );
    const did = w.cluster.happened.slice(from);
    expect(did.filter((d) => d.startsWith('drop'))).toEqual([]);
    goes();
    await w.service.retry(USER, ...at());
    expect(await drive('cleared at last')).toBe(S.FAILED);
    expect(data().real.state).toBe('cleared');
    expect(w.instance.lastError).toMatch(/was removed/);
  });
});
