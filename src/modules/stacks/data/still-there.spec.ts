/* eslint-disable sonarjs/misplaced-loop-counter --
   Each round looks again at what the rest of the test changes, and `i` only
   bounds how long. */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { StackInstanceState as S } from '../core/stack-instance-state.core';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../testing/executor-world';
import { InstanceData, isAtWork } from './instance-data.core';

const USER = { userId: REQUESTER } as never;
const MINUTE = 60_000;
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
  metadata: { name: 'shop-api-7c5b', deletionTimestamp: '2026-01-01' },
  spec: { nodeName: 'worker-2' },
  status: { phase: 'Running' },
};
const LABELS = {
  'flui.cloud/resource': 'scheduled-job',
  'flui.cloud/scheduled-job': 'nightly',
};
const NOT_DOWNLOADED = {
  metadata: { name: 'nightly-291-x', labels: LABELS },
  spec: { nodeName: 'worker-2' },
  status: {
    phase: 'Pending',
    containerStatuses: [{ state: { waiting: { reason: 'ImagePullBackOff' } } }],
  },
};

let w: ExecutorWorld;
const api = () => w.appOf('api');
const data = () => (w.instance as unknown as { data: InstanceData }).data;
const did = () => w.cluster.happened;
const at = () => [w.instance.projectId, INSTANCE] as const;
const nightly = () => w.tables.jobs.find((j) => j.applicationId === api().id);
const isSuspended = () => w.cluster.suspended.get(nightly().resourceName);
const stays = (pod: object) => {
  w.cluster.staying.set(api().id, [pod]);
  w.pods.set(api().id, [pod]);
};
const goes = () => {
  w.cluster.staying.clear();
  w.pods.clear();
};

/** Passes, each when it is due, until nothing asks for another or so many minutes went by. */
const drive = async (minutes = 60): Promise<number> => {
  const from = Date.now();
  const passed = () => (Date.now() - from) / MINUTE;
  while (passed() < minutes) {
    let wait: number | null = 10_000;
    try {
      wait = (await w.executor.advance(INSTANCE)).againInMs;
    } catch {
      w.revive();
    }
    if (wait === null) return passed();
    w.settleReleases();
    jest.setSystemTime(Date.now() + wait);
  }
  return passed();
};

/** To a version it does not run. */
const update = (more: object) => {
  const letter = w.instance.versions[0]?.ref === w.digest('d') ? 'e' : 'd';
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
const ASKS = {
  'a step of an update': () => update({}),
  'a save': () => update({ saveData: true }),
  'data made empty': () => w.service.recreateData(USER, ...at()),
  'saved data put back': () => w.service.restoreSavedData(USER, ...at()),
};
const WORK = /^(step|save|restore|drop (?!flui-saved-)|copy)/;

beforeEach(async () => {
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
  w = await executorWorld();
  w.cluster.files['flui.yaml'] = FLUI_YAML;
  await drive();
  expect(w.instance.state).toBe(S.READY);
  // Those of a copy are off until a person switches them on.
  nightly().enabled = true;
});
afterEach(() => jest.useRealTimers());

/** Asked for the data itself, which is over once it stops before any of the old went. */
const isForData = (ask: string) => /^data|^saved/.test(ask);

const saved = async (ask: string) => {
  if (ask !== 'saved data put back') return;
  await update({ saveData: true });
  await drive();
  expect(w.instance.state).toBe(S.READY);
};

describe.each(Object.keys(ASKS) as Array<keyof typeof ASKS>)(
  'an application that does not stop, for %s',
  (ask) => {
    let from = 0;
    beforeEach(async () => {
      await saved(ask);
      stays(CLOSING);
      from = did().length;
      await ASKS[ask]();
    });
    const worked = () =>
      did()
        .slice(from)
        .filter((d) => WORK.test(d));

    it('is waited for as long as anything else, and then named', async () => {
      const took = await drive();
      expect(took).toBeGreaterThanOrEqual(20);
      expect(took).toBeLessThan(21);
      expect(w.instance.state).toBe(S.FAILED);
      expect(w.instance.lastError).toMatch(
        /"api": It did not stop in 20 minutes, .*"shop-api-7c5b" is still closing on the server "worker-2"\. Check that this server answers, in "Nodes" on the page of its cluster\./,
      );
      expect(w.instance.lastError.includes('Then try again')).toBe(
        !isForData(ask),
      );
      expect(worked()).toEqual([]);
    });

    it('may be asked again, and is waited for anew', async () => {
      await drive();
      if (isForData(ask)) await ASKS[ask]();
      else await w.service.retry(USER, ...at());
      expect(await drive(15)).toBeGreaterThanOrEqual(15);
      expect(w.instance.state).toBe(S.PREPARING);
      goes();
      await drive();
      expect(w.instance.state).toBe(S.READY);
      expect(worked()).not.toEqual([]);
      expect(api()).toMatchObject({ replicas: 2, status: 'running' });
      expect(data()).toMatchObject({ paused: {} });
      expect(data().waiting).toBeUndefined();
    });

    it('is not waited for longer because the worker dies meanwhile', async () => {
      const began = Date.now();
      await drive(5);
      const dying = Date.now();
      for (let n = 1; ; n++) {
        const { calls } = w.life;
        w.life.dieAt = calls + n;
        const died = await w.executor.advance(INSTANCE).then(
          () => false,
          () => true,
        );
        w.revive();
        if (!died) break;
        jest.setSystemTime(Date.now() + 10_000);
      }
      // Those in which nobody came to look do not count.
      const lost = Date.now() - dying;
      await drive();
      expect(w.instance.state).toBe(S.FAILED);
      expect((Date.now() - began - lost) / MINUTE).toBeLessThan(21);
      expect(worked()).toEqual([]);
    });
  },
);

it.each(['a step of an update', 'a save'] as const)(
  'starts again what was stopped for %s that did not begin',
  async (ask) => {
    stays(CLOSING);
    await ASKS[ask]();
    await drive();
    expect(api()).toMatchObject({ replicas: 2, status: 'running' });
    expect(isSuspended()).toBe(false);
  },
);

describe('what has not started yet', () => {
  it('is waited for: it may start at any moment, and write', async () => {
    const wrote: string[] = [];
    const own = { ...NOT_DOWNLOADED, metadata: { name: 'shop-api-1' } };
    stays(own);
    const from = did().length;
    await ASKS['data made empty']();
    await drive(5);
    // Its image downloads after all.
    stays({ ...own, status: { phase: 'Running' } });
    await drive(5);
    wrote.push(...did().slice(from));
    expect(wrote.filter((d) => WORK.test(d))).toEqual([]);
    stays({ ...own, status: { phase: 'Succeeded' } });
    await drive();
    expect(w.instance.state).toBe(S.READY);
  });

  /** A run of its schedule whose image never downloads, and the pod it made. */
  const run = (status: object = {}) => ({
    kind: 'Job',
    metadata: {
      name: 'nightly-291',
      labels: { ...LABELS, 'flui-app-id': api().id },
    },
    status,
  });
  const pod = (status: object = NOT_DOWNLOADED.status) => ({
    ...NOT_DOWNLOADED,
    metadata: {
      name: 'nightly-291-x',
      labels: { ...LABELS, 'job-name': 'nightly-291' },
    },
    status,
  });
  const starts = (job: object, itsPod: object) => {
    w.cluster.objects.set('Job/nightly-291', job as never);
    stays(itsPod);
  };

  it('is named with its schedule, what keeps it and what to check, never a log it has not', async () => {
    w.cluster.stuck.add('nightly-291-x');
    stays(pod());
    await ASKS['a save']();
    await drive();
    expect(w.instance.lastError).toMatch(
      /A run of its schedule "nightly" \("nightly-291-x"\) has not started on the server "worker-2", because its image does not download, and it may still start\. Check that its image exists/,
    );
    expect(w.instance.lastError).not.toContain('log');
  });

  it('says that no server has room for it, when that is so', async () => {
    const scheduled = { type: 'PodScheduled', status: 'False' };
    stays({
      metadata: { name: 'shop-api-1' },
      status: { phase: 'Pending', conditions: [scheduled] },
    });
    await ASKS['a save']();
    await drive();
    expect(w.instance.lastError).toMatch(
      /"shop-api-1" has not started, because no server has room for it.*Free some room on the cluster/,
    );
    expect(w.instance.lastError).not.toContain('log');
  });

  it.each(['a save', 'data made empty'] as const)(
    'goes when it is of a schedule and never ran, so %s goes on',
    async (ask) => {
      starts(run({ active: 1 }), pod());
      await ASKS[ask]();
      expect(await drive()).toBeLessThan(10);
      expect(w.instance.state).toBe(S.READY);
      expect(w.cluster.objects.has('Job/nightly-291')).toBe(false);
    },
  );

  it('is left to its end when it ran, or began right before it was taken away', async () => {
    const ran = pod({ phase: 'Running' });
    const again = pod({
      phase: 'Pending',
      containerStatuses: [{ restartCount: 1, state: { waiting: {} } }],
    });
    for (const itsPod of [ran, again, pod()]) {
      // The cluster refuses what is not as it was read any more.
      const isRunning = itsPod === ran || itsPod === again;
      if (!isRunning) w.cluster.stuck.add('nightly-291');
      starts(run({ active: 1 }), itsPod);
      const from = did().length;
      await ASKS['data made empty']();
      await drive();
      expect(w.instance.state).toBe(S.FAILED);
      expect(w.cluster.objects.has('Job/nightly-291')).toBe(true);
      expect(
        did()
          .slice(from)
          .filter((d) => WORK.test(d)),
      ).toEqual([]);
      goes();
      w.cluster.objects.delete('Job/nightly-291');
      await w.service.retry(USER, ...at());
      await drive();
      expect(w.instance.state).toBe(S.READY);
    }
  });

  it('counts between two tries too, when nothing of it is there', async () => {
    const between = run({ failed: 1 });
    w.cluster.objects.set('Job/nightly-291', between as never);
    const from = did().length;
    await ASKS['data made empty']();
    await drive(10);
    expect(
      did()
        .slice(from)
        .filter((d) => WORK.test(d)),
    ).toEqual([]);
    between.status = { conditions: [{ type: 'Failed', status: 'True' }] };
    await drive();
    expect(w.instance.state).toBe(S.READY);
  });
});

it('does not count the time Flui was not running', async () => {
  stays(CLOSING);
  await ASKS['data made empty']();
  await drive(15);
  expect(w.instance.state).toBe(S.PREPARING);
  jest.setSystemTime(Date.now() + 3 * 60 * MINUTE);
  await w.executor.advance(INSTANCE);
  expect(w.instance.state).toBe(S.PREPARING);
  const more = await drive();
  expect(more).toBeGreaterThan(3);
  expect(more).toBeLessThan(8);
  expect(w.instance.state).toBe(S.FAILED);
});

describe('what does not go away', () => {
  it('ends a request for its jobs, and touches no data', async () => {
    const jobs = w.cluster.jobs().map((j) => j.metadata.name);
    expect(jobs).not.toEqual([]);
    for (const name of jobs) w.cluster.stuck.add(name);
    const from = did().length;
    await ASKS['data made empty']();
    const took = await drive();
    expect(took).toBeGreaterThanOrEqual(20);
    expect(took).toBeLessThan(22);
    expect(w.instance.state).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(
      /The last jobs on its data were not gone after 20 minutes.*in "Nodes".*None of its data was touched/,
    );
    expect(
      did()
        .slice(from)
        .filter((d) => WORK.test(d)),
    ).toEqual([]);
  });

  it('of an earlier save stays declared, and keeps nobody from the instance', async () => {
    await update({ saveData: true });
    await drive();
    const old = data().saved.volumes.map((v) => v.kept);
    for (const name of old) w.cluster.stuck.add(name);
    await update({ saveData: true });
    expect(await drive()).toBeLessThan(23);
    expect(w.instance.state).toBe(S.READY);
    expect(data().saving).toBeDefined();
    expect(data().saved.volumes.map((v) => v.kept)).not.toEqual(old);
    w.cluster.stuck.clear();
    await update({ saveData: true });
    await drive();
    expect(data().saving).toBeUndefined();
    expect(
      [...w.cluster.contents.keys()].filter((c) => c.startsWith('flui-saved')),
    ).toEqual(data().saved.volumes.map((v) => v.kept));
  });
});

describe('other data asked for, that stops before any of the old went', () => {
  const ASKED = ['data made empty', 'saved data put back'] as const;
  const stuck = async (ask: (typeof ASKED)[number]) => {
    await saved(ask);
    stays(CLOSING);
    const from = did().length;
    await ASKS[ask]();
    await drive();
    expect(w.instance.state).toBe(S.FAILED);
    goes();
    return from;
  };
  const lost = (from: number) =>
    did()
      .slice(from)
      .filter((d) => /^(drop (?!flui)|restore|step)/.test(d));

  it.each(ASKED)('is over, and says so: %s', async (ask) => {
    await stuck(ask);
    expect(w.instance.lastError).toMatch(
      /None of its data was touched, and it is not going to be.*What was running is stopped: try again to start all of it as it was/,
    );
    expect(w.instance.lastError).toContain('scheduled jobs are held back');
  });

  it.each(ASKED)(
    'leaves all of it as it was once it is tried again: %s',
    async (ask) => {
      const { versions } = structuredClone(w.instance);
      const from = await stuck(ask);
      await w.service.retry(USER, ...at());
      await drive();
      expect(w.instance.state).toBe(S.READY);
      expect(lost(from)).toEqual([]);
      expect(api()).toMatchObject({ replicas: 2, status: 'running' });
      expect(isSuspended()).toBe(false);
      if (ask === 'data made empty') {
        expect(w.instance.versions).toEqual(versions);
      }
    },
  );

  it.each(ASKED)(
    'is not carried out by an update that comes after it: %s',
    async (ask) => {
      const from = await stuck(ask);
      await update({});
      await drive();
      expect(w.instance.state).toBe(S.READY);
      expect(lost(from)).toEqual(['step npm run migrate']);
      expect(data().applied).not.toEqual({});
    },
  );

  it('goes on once some of the old is gone, and nothing else is done to it before', async () => {
    w.cluster.stuck.add('data-umami-db-c0d3x1-0');
    await ASKS['data made empty']();
    await drive();
    expect(w.instance.state).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(
      /The data to be replaced was not all gone after 20 minutes.*in "Nodes".*Some of the old data may be gone already, .*Try again to go on.*, or start again with empty data/,
    );
    await expect(update({})).rejects.toMatchObject({
      response: { statusCode: 409 },
    });
    w.cluster.stuck.clear();
    await w.service.retry(USER, ...at());
    await drive();
    expect(w.instance.state).toBe(S.READY);
    expect(data().begun).toBeUndefined();
    await update({});
  });
});

describe('what is of no application and has a volume open', () => {
  const claimOfDb = 'data-api-db-c0d3x1-0';
  const open = (more: { readOnly?: boolean; init?: object } = {}) => {
    const mount = { name: 'v', readOnly: !!more.readOnly };
    const program = { name: 'by-hand', volumeMounts: [mount] };
    return {
      metadata: { name: 'by-hand' },
      spec: {
        nodeName: 'worker-2',
        volumes: [
          { name: 'v', persistentVolumeClaim: { claimName: claimOfDb } },
        ],
        ...(more.init
          ? { initContainers: [program], containers: [{ name: 'sends' }] }
          : { containers: [program] }),
      },
      status: {
        phase: 'Running',
        initContainerStatuses: [{ name: 'by-hand', state: more.init }],
      },
    };
  };

  it('is waited for before a save, and named when it does not go', async () => {
    w.strangers.push(open());
    const from = did().length;
    await ASKS['a save']();
    const minutes = await drive();
    expect(minutes).toBeGreaterThanOrEqual(20);
    expect(minutes).toBeLessThan(25);
    expect(w.instance.state).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(
      /"postgres": Something else had its data open for 20 minutes.*"by-hand" is still going on the server "worker-2"/,
    );
    expect(
      did()
        .slice(from)
        .filter((d) => WORK.test(d)),
    ).toEqual([]);
    expect(api()).toMatchObject({ status: 'running' });
  });

  it('does not use up the times a copy may begin anew', async () => {
    w.strangers.push(open());
    await ASKS['a save']();
    await drive(15);
    expect(data().still?.rounds ?? 0).toBe(0);
    const { attempt } = await w.service.get(USER, ...at());
    expect(attempt.waitingFor).toEqual(['"by-hand" to let go of its data']);
    w.strangers.length = 0;
    await drive();
    expect(w.instance.state).toBe(S.READY);
    expect(data().saved).toBeTruthy();
  });

  it.each([
    ['only reads', { readOnly: true }],
    ['is done with it', { init: { terminated: { exitCode: 0 } } }],
  ])('is not waited for by a save when it %s', async (_, more) => {
    w.strangers.push(open(more));
    await ASKS['a save']();
    expect(await drive()).toBeLessThan(10);
    expect(w.instance.state).toBe(S.READY);
  });

  it('keeps the old data from being thrown away, even when it only reads', async () => {
    const from = did().length;
    w.strangers.push(open({ readOnly: true }));
    await ASKS['data made empty']();
    await drive();
    expect(w.instance.state).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(/"by-hand".*None of its data was/);
    expect(
      did()
        .slice(from)
        .filter((d) => WORK.test(d)),
    ).toEqual([]);
  });
});

describe('a save that was cut short', () => {
  const cut = async () => {
    await ASKS['a save']();
    for (let i = 0; !did().some((d) => d.startsWith('save')); i++) {
      if (i > 60) throw new Error('It never saved');
      await w.executor.advance(INSTANCE);
      w.settleReleases();
    }
    w.life.silent = true;
    await drive();
    w.life.silent = false;
    expect(w.instance.state).toBe(S.FAILED);
  };
  const isFree = () => w.own().every((app) => !isAtWork(data(), app.id));

  it('says that the data is as it was, and starts again when it is asked to', async () => {
    await cut();
    expect(w.instance.lastError).toMatch(
      /All its data is as it was.*Try again to start what was stopped/,
    );
    expect(isFree()).toBe(false);
    await w.service.retry(USER, ...at());
    await drive();
    expect(w.instance.state).toBe(S.READY);
    expect(data().saved.volumes.length).toBeGreaterThan(0);
    expect(isFree()).toBe(true);
  });

  it('holds back nothing once it is ready, even when what it left does not go', async () => {
    await cut();
    for (const c of w.cluster.contents.keys()) {
      if (c.startsWith('flui-saved-')) w.cluster.stuck.add(c);
    }
    expect(w.cluster.stuck.size).toBeGreaterThan(0);
    await update({});
    await drive();
    expect(w.instance.state).toBe(S.READY);
    expect(data().saving).toBeTruthy();
    expect(isFree()).toBe(true);
  });
});

describe('the schedules of a database', () => {
  it.each(['a step of an update', 'a save'] as const)(
    'do not start during %s either, and a run of theirs is waited for',
    async (ask) => {
      const db = w.appOf('api-db');
      const backup = {
        ...nightly(),
        id: 'job-db',
        applicationId: db.id,
        resourceName: 'api-db-backup',
      };
      w.tables.jobs.push(backup as never);
      const run = {
        kind: 'Job',
        metadata: {
          name: 'backup-1',
          labels: { ...LABELS, 'flui-app-id': db.id },
        },
        status: { active: 1, ready: 1 } as object,
      };
      w.cluster.objects.set('Job/backup-1', run as never);
      w.cluster.stuck.add('backup-1');
      const from = did().length;
      const worked = () =>
        did()
          .slice(from)
          .filter((d) => WORK.test(d));
      await ASKS[ask]();
      await drive(10);
      expect(w.cluster.suspended.get('api-db-backup')).toBe(true);
      expect(worked()).toEqual([]);
      run.status = { conditions: [{ type: 'Complete', status: 'True' }] };
      await drive();
      expect(w.instance.state).toBe(S.READY);
      expect(worked()).not.toEqual([]);
      expect(w.cluster.suspended.get('api-db-backup')).toBe(false);
    },
  );
});

describe('the schedules of an application', () => {
  /** What was done to the data while one could have started by itself. */
  const watched = () => {
    const met: string[] = [];
    const push = did().push.bind(did());
    did().push = (...events: string[]) => {
      met.push(...events.filter((e) => WORK.test(e) && !isSuspended()));
      return push(...events);
    };
    return met;
  };

  it.each(Object.keys(ASKS) as Array<keyof typeof ASKS>)(
    'do not start while there is %s, wherever the worker dies, and then do again',
    async (ask) => {
      await saved(ask);
      const met = watched();
      const before = w.life.calls;
      await ASKS[ask]();
      await drive();
      const calls = w.life.calls - before;
      expect([w.instance.state, met, isSuspended()]).toEqual([
        S.READY,
        [],
        false,
      ]);
      for (let n = 1; n < calls; n += 7) {
        await ASKS[ask]();
        w.life.dieAt = w.life.calls + n;
        await drive();
        w.life.dieAt = 0;
        expect([n, w.instance.state, met, isSuspended()]).toEqual([
          n,
          S.READY,
          [],
          false,
        ]);
        expect(data().suspended).toBeUndefined();
      }
    },
    120_000,
  );

  it('do not start either when somebody had stopped the application', async () => {
    await w.management.stop(api().id);
    const met = watched();
    await ASKS['data made empty']();
    await drive();
    expect([met, isSuspended()]).toEqual([[], false]);
  });

  it('stay off when a person switched them off', async () => {
    nightly().enabled = false;
    await ASKS['data made empty']();
    await drive();
    expect(isSuspended()).toBeUndefined();
  });

  it('wait for what is still to be done to the data when it could not go on', async () => {
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    await ASKS['a step of an update']();
    await drive();
    expect(w.instance.state).toBe(S.NEEDS_CHECK);
    expect(isSuspended()).toBe(true);
    w.cluster.fails.clear();
    await w.service.retry(USER, ...at(), { dataChecked: true });
    await drive();
    expect([w.instance.state, isSuspended()]).toEqual([S.READY, false]);
  });
});
