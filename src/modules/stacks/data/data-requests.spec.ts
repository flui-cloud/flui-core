jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ConflictException, ForbiddenException } from '@nestjs/common';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../testing/executor-world';
import { isCopySpace } from '../core/instance-space.manifest';
import { seal } from '../testing/stack-copy-world';
import { InstanceData, isAtWork } from './instance-data.core';

const USER = { userId: REQUESTER } as never;
const MINUTE = 60_000;
const SEEDS = Number(process.env.DATA_REQUESTS_SEEDS ?? 40);
const FIRST_SEED = Number(process.env.DATA_REQUESTS_FROM ?? 110);
const FLUI_YAML = `apiVersion: flui.cloud/v1beta1
kind: Application
metadata:
  name: api
deploy:
  port: 3000
init:
  - name: migrate
    run: npm run migrate
    on: [empty, update]
`;
const CLOSING = {
  metadata: { name: 'late', deletionTimestamp: '2026-01-01' },
  spec: { nodeName: 'worker-2' },
  status: { phase: 'Running' },
};
/** What stops a request before, and after, some of the old data went. */
const MORE_OFTEN = [
  'a volume stays',
  'a volume stays',
  'a volume stays',
  'a part does not stop',
  'a part does not stop',
  'the cluster does not answer',
  'the right to the data goes',
  'the original goes',
  'a load does not stop',
];
const HOLDERS = ['api', 'api-db', 'umami-db'];
const OLDER = '0b0c0d0e-0000-4000-8000-000000000001';
const NEWER = '0b0c0d0e-0000-4000-8000-000000000002';

const opened = (claimName: string) => ({
  metadata: { name: 'by-hand' },
  spec: {
    volumes: [{ name: 'v', persistentVolumeClaim: { claimName } }],
    containers: [{ name: 'x', volumeMounts: [{ name: 'v' }] }],
  },
  status: { phase: 'Running' },
});

let w: ExecutorWorld;
/** What was done, for when it goes wrong. */
let story: string[];
let tampered: string | undefined;
let written = 0;

const data = () => (w.instance as unknown as { data: InstanceData }).data;
const at = () => [w.instance.projectId, INSTANCE] as const;
const isKept = (claim: string) => claim.startsWith('flui-saved-');
const claims = (kept: boolean) =>
  [...w.cluster.contents.keys()].filter((c) => isKept(c) === kept).sort();
const timesOf = (all: string[]) => [
  ...new Set(all.map((c) => w.cluster.contents.get(c)?.has.split(' on ')[0])),
];
const write = () => {
  written += 1;
  for (const c of claims(false)) {
    w.cluster.contents.get(c).has = `time ${written} on ${c}`;
  }
};
const wrong = (what: string): never => {
  throw new Error(`${what}\n${story.join('\n')}\n${w.instance.lastError}`);
};

const ofLoads = () =>
  [...w.cluster.objects.values()].filter(
    (o) =>
      ['Job', 'Secret', 'NetworkPolicy'].includes(o.kind) &&
      o.metadata.name.startsWith('flui-copy-') &&
      !o.metadata.name.startsWith('flui-copy-steps') &&
      !o.metadata.name.startsWith('flui-copy-poolers'),
  );
/** What is stuck in it keeps it there. */
const isHeld = ({ name }: { name: string }) =>
  ofLoads().some(
    ({ metadata }) =>
      metadata.namespace === name && w.cluster.stuck.has(metadata.name),
  );
/** Nothing is loaded but what was asked for last, once, and nothing of it is left when it is over. */
const lookAtLoads = () => {
  const { runs, real } = data();
  const jobs = ofLoads().filter((o) => o.kind === 'Job');
  if (jobs.length > 1) wrong(`${jobs.length} loads at once`);
  for (const { metadata } of jobs) {
    const run = runs.find((r) => metadata.name === `flui-copy-${r.id}`);
    if (!run || run.closed) wrong('A load goes on that was given up');
    const chosen = w.instance.realData.databases?.find(
      (c) => c.component === 'postgres',
    );
    const wanted = chosen?.fresh
      ? data().fresh?.of.postgres?.chosen?.artifactId
      : chosen?.artifactId;
    if (chosen?.fresh && !wanted) wrong('A load without the backup it is of');
    if (
      run.generation === w.instance.realData.generation &&
      run.backup?.artifactId !== wanted
    ) {
      wrong('Another backup is loaded than the one that was asked for');
    }
  }
  const asked = w.protection.jobs.map((j) => j.triggerContext.takenFor);
  if (new Set(asked).size < asked.length) wrong('A backup was taken twice');
  const open = runs.filter(
    (r) => r.closed && ['starting', 'running'].includes(r.state),
  );
  if (open.length) wrong(`${open[0].kind} is over and still going`);
  if (![S.READY, S.FAILED].includes(w.instance.state)) return;
  // Its cluster did not answer until Flui stopped trying: that is said, and the next request takes it away.
  const isAway = original().clusterId !== w.instance.clusterId;
  if (isAway && real?.state === 'clearing') return;
  // One that does not stop is told, and goes with whatever is asked next.
  const left = ofLoads()
    .filter((o) => !w.cluster.stuck.has(o.metadata.name))
    .map((o) => `${o.kind} ${o.metadata.name}`);
  if (left.length) wrong(`Left when it is over: ${left.join(', ')}`);
  const spaces = [...w.cluster.objects.values()].filter(
    ({ kind, metadata }) =>
      kind === 'Namespace' && isCopySpace(metadata.name) && !isHeld(metadata),
  );
  if (spaces.length) wrong(`${spaces[0].metadata.name} was left behind`);
  if (
    w.instance.state === S.READY &&
    real &&
    !['ready', 'cleared'].includes(real.state)
  ) {
    wrong(`Ready with data of the original that is ${real.state}`);
  }
};

/** What holds at every moment, whatever was asked and whatever broke. */
const look = () => {
  lookAtLoads();
  const { saved, begun, restoring } = data();
  if (saved && saved.at !== tampered) {
    const on = saved.volumes.map((v) => v.kept);
    if (on.some((c) => !w.cluster.contents.get(c)?.isWhole)) {
      wrong('What was saved is not whole');
    }
    const times = timesOf(on);
    if (times.length !== 1 || times[0] === 'new') {
      wrong(`What was saved is of ${times.join(' and ')}`);
    }
  }
  if (begun || restoring?.length) {
    const up = HOLDERS.filter((name) => w.appOf(name).replicas > 0);
    if (up.length) wrong(`${up.join(', ')} runs on half of its data`);
    if (w.instance.state === S.READY) wrong('Ready on half of its data');
  }
  if (w.instance.state !== S.READY) return;
  const held = w.own().filter((app) => isAtWork(data(), app.id));
  if (held.length) wrong('Ready, and nothing of it may be started');
  const live = claims(false);
  const times = timesOf(live);
  if (live.length !== 3 || times.length !== 1) {
    wrong(`Ready with ${live.length} volumes of ${times.join(' and ')}`);
  }
};

const drive = async (each: () => void = () => undefined): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    let wait: number | null = 10_000;
    try {
      wait = (await w.executor.advance(INSTANCE)).againInMs;
    } catch (error) {
      if (!w.life.dead) throw error;
      w.revive();
    }
    look();
    if (wait === null) return;
    each();
    w.settleReleases();
    jest.setSystemTime(Date.now() + Math.max(wait, MINUTE / 6));
  }
  wrong('It never ended');
};

const update = (letter: string, more: object = {}) => {
  if (!w.tables.builds.some((b) => b.imageDigest === w.digest(letter))) {
    w.tables.builds.push({
      id: `build-${letter}`,
      applicationId: w.api.id,
      status: 'COMPLETED',
      commitSha: letter.repeat(40),
      imageRef: `ghcr.io/acme/shop:${letter}`,
      imageDigest: w.digest(letter),
      createdAt: new Date(),
    } as never);
  }
  const to = [
    { component: 'api', from: 'artifact' as const, ref: w.digest(letter) },
  ];
  return w.service.update(USER, ...at(), to, more);
};
const other = () => {
  const now = w.instance.versions[0]?.ref;
  return ['d', 'e', 'f'].find((l) => w.digest(l) !== now);
};
const fromOriginal = (artifactId?: string, fresh?: boolean) =>
  w.service.recreateFromOriginal(USER, ...at(), {
    confirm: 'Shop',
    withoutAnonymization: true,
    databases: [
      {
        component: 'postgres',
        use: 'copy',
        ...(artifactId ? { from: 'backup', artifactId } : {}),
        ...(fresh ? { from: 'backup', fresh } : {}),
      },
      { component: 'umami-db', use: 'empty' },
      { component: 'api', use: 'empty' },
    ],
  });
const ASKS: Record<string, () => Promise<unknown>> = {
  'the original': () => fromOriginal(),
  'a backup': () => fromOriginal(NEWER),
  'an older backup': () => fromOriginal(OLDER),
  'a new backup': () => fromOriginal(undefined, true),
  'put back': () => w.service.restoreSavedData(USER, ...at()),
  empty: () => w.service.recreateData(USER, ...at()),
  update: () => update(other(), { dataChecked: true }),
  'update and save': () => update(other(), { saveData: true }),
  'try again': () => w.service.retry(USER, ...at(), { dataChecked: true }),
};
const mend = () => {
  w.cluster.stuck.clear();
  w.cluster.staying.clear();
  w.pods.clear();
  w.cluster.fails.clear();
  w.cluster.looks.clear();
  w.cluster.said.noLogs = false;
  w.life.dieAt = 0;
  w.strangers.length = 0;
  w.access.refuses.clear();
  original().deletedAt = null;
  w.protection.becomes = 'completed';
};
const original = () =>
  w.tables.apps.find(
    (a) => a.componentName === 'postgres' && !a.stackInstanceId,
  );
const ask = async (what: string): Promise<boolean> => {
  try {
    await ASKS[what]();
    story.push(`asked: ${what}`);
    return true;
  } catch (error) {
    if (w.life.dead) {
      w.revive();
      story.push(`died while asked: ${what}`);
      return true;
    }
    const isRefusal =
      error instanceof ConflictException || error instanceof ForbiddenException;
    if (!isRefusal) throw error;
    story.push(`refused: ${what}`);
    return false;
  }
};
const settled = () => {
  story.push(
    `${w.instance.state}, half: ${!!data().begun}, ${w.cluster.happened.length}`,
  );
  if (w.instance.state === S.READY) write();
};

const world = async (isAway = false) => {
  story = [];
  tampered = undefined;
  written = 0;
  w = await executorWorld();
  w.cluster.files['flui.yaml'] = FLUI_YAML;
  w.recordOtherwise(({ components, source }) => {
    if (isAway) source.clusterId = 'c0';
    Object.assign(components.find((c) => c.name === 'api').configuration, {
      volumes: [{ name: 'files', mountPath: '/files', size: '1Gi' }],
    });
  });
  w.backups.kept.push(backup(OLDER, 20), backup(NEWER, 21));
  const { id: _, createdAt: __, ...gives } = backup(NEWER, 21);
  w.protection.gives = gives;
  w.protection.policies[0].scopeSelector.applicationIds.push(original().id);
  if (isAway) {
    for (const app of w.tables.apps) {
      if (!app.stackInstanceId) app.clusterId = 'c0';
    }
    w.tables.clusters.push({
      id: 'c0',
      name: 'origin',
      kubeconfigEncrypted: seal('kc of the original'),
    } as never);
  }
  await drive();
  expect(w.instance.state).toBe(S.READY);
  write();
};
const backup = (id: string, day: number) => ({
  id,
  engine: 'postgres-dump',
  engineClass: 'database',
  engineRef: id,
  engineVersion: '17.6',
  sizeBytes: '5000',
  createdAt: new Date(`2026-12-${day}T10:00:00Z`),
  manifestSummary: {
    applicationId: original().id,
    identities: { user: 'postgres-q1w2e3', database: 'postgres-q1w2e3' },
    contents: { database: 'postgres-q1w2e3', tables: 12, bytes: 1024 ** 2 },
  },
  metadata: {},
  locations: [{ destinationId: 'store', state: 'available' }],
});

beforeEach(() => {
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
afterEach(() => jest.useRealTimers());

const random = (seed: number) => {
  let s = seed;
  return () => {
    s = Math.trunc(s + 0x6d2b79f5);
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

describe('data that was half gone when a request stopped', () => {
  const half = async () => {
    await world();
    await ask('update and save');
    await drive();
    settled();
    w.cluster.stuck.add('data-umami-db-c0d3x1-0');
    await ask('put back');
    await drive();
    expect(w.instance.state).toBe(S.FAILED);
    expect(claims(false)).toHaveLength(1);
  };

  it.each(['put back', 'empty'])(
    'stays so when another one fails before it begins: %s',
    async (second) => {
      await half();
      const saved = structuredClone(data().saved);
      w.cluster.staying.set(w.appOf('api').id, [CLOSING]);
      w.pods.set(w.appOf('api').id, [CLOSING]);
      await ask(second);
      await drive();
      expect(w.instance.state).toBe(S.FAILED);
      expect(w.instance.lastError).toMatch(/old data may be gone already/);
      expect(w.instance.lastError).toMatch(/start again with empty data/);
      expect(w.instance.lastError).not.toContain('None of its data was');
      expect(await ask('update and save')).toBe(false);
      mend();
      expect(await ask('try again')).toBe(true);
      await drive();
      expect(w.instance.state).toBe(S.READY);
      expect(timesOf(claims(false))).toEqual([
        second === 'empty' ? 'new' : 'time 1',
      ]);
      expect(data().saved).toEqual(saved);
    },
  );

  it('says how to go on when what was saved cannot be read any more', async () => {
    await half();
    mend();
    tampered = data().saved.at;
    w.cluster.contents.get(claims(true)[0]).has = 'something else';
    await ask('try again');
    await drive();
    expect(w.instance.state).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(/not as it was when it was saved/);
    expect(w.instance.lastError).toMatch(/start again with empty data/);
    await expect(update(other(), { saveData: true })).rejects.toMatchObject({
      response: { message: expect.stringMatching(/start again with empty/) },
    });
    await ask('empty');
    await drive();
    expect(w.instance.state).toBe(S.READY);
  });
});

it(`is never ready on half of its data, nor is half of it saved, over ${SEEDS} runs of requests that break anywhere`, async () => {
  const seen = new Set<string>();
  for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed++) {
    const next = random(seed);
    const one = <T>(all: T[]): T => all[Math.floor(next() * all.length)];
    // On another cluster its data comes from backups only.
    await world(seed % 4 === 0);
    story.push(`seed ${seed}`);
    let late: string | undefined;
    const LATE: Record<string, () => void> = {
      logs: () => {
        w.cluster.said.noLogs = false;
      },
      silence: () => {
        w.life.silent = true;
      },
    };
    /** Most of all while something is being loaded. */
    const LOADING: Record<string, () => void> = {
      right: () => void w.access.refuses.add('data:copy'),
      original: () => {
        original().deletedAt = new Date();
      },
      load: () => {
        const [load] = ofLoads();
        if (load) w.cluster.stuck.add(load.metadata.name);
        w.access.refuses.add('data:copy');
      },
    };
    const BREAKS: Record<string, () => void> = {
      nothing: () => undefined,
      'nothing at all': () => undefined,
      'a volume stays': () =>
        void w.cluster.stuck.add(one([...claims(false), ...claims(true)])),
      'a part does not stop': () => {
        const { id } = one(w.own());
        w.cluster.staying.set(id, [CLOSING]);
        w.pods.set(id, [CLOSING]);
      },
      'the cluster does not answer': () => {
        late = 'silence';
      },
      'something has a volume open': () =>
        void w.strangers.push(opened(one(claims(false)))),
      'a save fails': () => void w.cluster.fails.set('a save', { exitCode: 1 }),
      'a restore fails': () =>
        void w.cluster.fails.set('a restore', { exitCode: 1 }),
      'a look fails': () => void w.cluster.fails.set('a look', { exitCode: 1 }),
      'a step fails': () =>
        void w.cluster.fails.set('npm run migrate', { exitCode: 1 }),
      'there is no room': () =>
        void w.cluster.looks.set(
          one([...claims(false), ...claims(true)]),
          'free=10',
        ),
      'no output can be read for a while': () => {
        w.cluster.said.noLogs = true;
        late = 'logs';
      },
      'the worker dies': () => {
        w.life.dieAt = w.life.calls + 1 + Math.floor(next() * 250);
      },
      'the load fails': () =>
        void w.cluster.fails.set('FLUI_COPY', { exitCode: 1 }),
      'the new backup fails': () => {
        w.protection.becomes = 'failed';
      },
      'the right to the data goes': () => {
        late = 'right';
      },
      'the original goes': () => {
        late = 'original';
      },
      'a load does not stop': () => {
        late = 'load';
      },
      'something starts a part': () => {
        late = one(HOLDERS);
      },
      'what was saved changes': () => {
        const [kept] = claims(true);
        if (!kept || !data().saved) return;
        tampered = data().saved.at;
        w.cluster.contents.get(kept).has = 'something else';
      },
    };
    for (let i = 0; i < 12; i++) {
      if (next() < 0.6) mend();
      const broken = one([...Object.keys(BREAKS), ...MORE_OFTEN]);
      story.push(`broken: ${broken}`);
      BREAKS[broken]();
      const what = one([...Object.keys(ASKS), 'put back', 'update and save']);
      if (!(await ask(what))) continue;
      const when = Math.floor(next() * 12);
      let pass = 0;
      await drive(() => {
        const isLoading = late in LOADING && next() < 0.7 && ofLoads().length;
        if (!late || (pass++ !== when && !isLoading)) return;
        const happen = LATE[late] ?? LOADING[late];
        if (happen) happen();
        else w.startBehind(late, { isGone: next() < 0.5 });
        late = undefined;
      });
      late = undefined;
      w.cluster.said.noLogs = false;
      w.life.silent = false;
      settled();
      seen.add(`${what}: ${w.instance.state}`);
    }
    // There is always a way out, also when the original can never be read again.
    mend();
    if (next() < 0.5) w.access.refuses.add('data:copy');
    if (next() < 0.5) original().deletedAt = new Date();
    await ask('empty');
    await drive();
    if (w.instance.state !== S.READY) wrong('It cannot be used any more');
  }
  if (SEEDS >= 40) {
    for (const what of Object.keys(ASKS)) {
      expect([...seen]).toContain(`${what}: ${S.READY}`);
      expect([...seen]).toContain(`${what}: ${S.FAILED}`);
    }
  }
}, 600_000);
