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
import type { InstanceData } from './instance-data.core';

const USER = { userId: REQUESTER } as never;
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
const FERRETDB = 'ghcr.io/ferretdb/postgres-documentdb:17-0.107.0';
const REDIS = 'docker.io/library/redis:8-alpine';

let w: ExecutorWorld;
const data = () => (w.instance as unknown as { data: InstanceData }).data;
const at = () => [w.instance.projectId, INSTANCE] as const;
const did = (from = 0) => w.cluster.happened.slice(from);
const isKept = (claim: string) => claim.startsWith('flui-saved-');
const contentOf = (claim: string) => w.cluster.contents.get(claim)?.has;
const kept = () => [...w.cluster.contents.keys()].filter(isKept).sort();
const live = () =>
  Object.fromEntries(
    [...w.cluster.contents]
      .filter(([claim]) => !isKept(claim))
      .map(([claim, { has }]) => [claim, has])
      .sort(),
  );
/** What runs of it writes: something else on every volume there is. */
const write = (what: string) => {
  for (const [claim, on] of w.cluster.contents) {
    if (!isKept(claim)) on.has = `${what} on ${claim}`;
  }
};
const running = () =>
  w.own().map(({ componentName, status, replicas, imageRef }) => ({
    componentName,
    status,
    replicas,
    imageRef,
  }));

/** A PostgreSQL, a Redis, and an application that keeps files. */
const world = async (database?: string, workloadKind = 'Deployment') => {
  w = await executorWorld();
  if (workloadKind === 'Deployment') w.cluster.files['flui.yaml'] = FLUI_YAML;
  w.recordOtherwise(({ components }) => {
    const of = (name: string) => components.find((c) => c.name === name);
    of('umami-db').image.ref = REDIS;
    if (database) of('api-db').image.ref = database;
    Object.assign(of('api').configuration, {
      volumes: [{ name: 'files', mountPath: '/files', size: '1Gi' }],
      workloadKind,
    });
  });
  expect(await w.drive()).toBe(S.READY);
  expect(Object.keys(live())).toHaveLength(3);
  write('first');
};
const update = async (letter: string, saveData = true) => {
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
  const to = { component: 'api', from: 'artifact', ref: w.digest(letter) };
  await w.service.update(USER, ...at(), [to] as never, { saveData });
};
const putBack = () => w.service.restoreSavedData(USER, ...at());
const view = async () => (await w.service.get(USER, ...at())).data;

describe('the data of an instance that is saved and put back', () => {
  it.each([undefined, FERRETDB])(
    'is all of it, whatever keeps it: %s',
    async (database) => {
      await world(database);
      const before = { live: live(), running: running() };
      await update('d');
      expect(await w.drive()).toBe(S.READY);
      expect(kept()).toHaveLength(3);
      expect((await view()).savedAt).toBeTruthy();
      write('later');
      const from = did().length;
      await putBack();
      expect(await w.drive()).toBe(S.READY);
      expect(live()).toEqual(before.live);
      expect(running()).toEqual(before.running);
      // Nothing is prepared again: that was on the volumes too.
      expect(did(from).filter((d) => d.startsWith('step'))).toEqual([]);
      // It may be put back once more.
      write('later still');
      await putBack();
      expect(await w.drive()).toBe(S.READY);
      expect(live()).toEqual(before.live);
    },
  );

  it('is not begun for a version whose command would run on a volume of its own: nothing stops for it', async () => {
    await world(undefined, 'StatefulSet');
    w.cluster.files['flui.yaml'] = FLUI_YAML;
    const before = { live: live(), running: running() };
    const from = did().length;
    await expect(update('d')).rejects.toMatchObject({
      response: {
        code: 'STACK_COPY_REFUSED',
        message: expect.stringContaining(
          'api: The step "migrate" is a command',
        ),
      },
    });
    expect(w.instance.state).toBe(S.READY);
    // Whoever does not save is told as soon as its steps are read.
    await update('d', false);
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('"migrate" is a command');
    expect(did(from)).toEqual([]);
    expect({ live: live(), running: running() }).toEqual(before);
  });

  it('is saved with the version that runs already, whose steps are over', async () => {
    await world(undefined, 'StatefulSet');
    await update('d', false);
    expect(await w.drive()).toBe(S.READY);
    w.cluster.files['flui.yaml'] = FLUI_YAML;
    await update('d');
    expect(await w.drive()).toBe(S.READY);
    expect(kept()).toHaveLength(3);
  });

  it('is not thrown away for new data a command could not run on', async () => {
    await world(undefined, 'StatefulSet');
    w.cluster.files['flui.yaml'] = FLUI_YAML.replace(/on: \[.*/, 'on: [empty]');
    await update('d', false);
    expect(await w.drive()).toBe(S.READY);
    const before = { live: live(), running: running() };
    const from = did().length;
    await w.service.recreateData(USER, ...at());
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('"migrate" is a command');
    expect(did(from)).toEqual([]);
    expect({ live: live(), running: running() }).toEqual(before);
  });

  it('is of one moment: all of it is stopped before the first is saved, and until the last is', async () => {
    await world();
    const from = did().length;
    await update('d');
    await w.drive();
    const all = did(from);
    const first = all.findIndex((d) => d.startsWith('save'));
    const last = all.map((d) => d.split(' ')[0]).lastIndexOf('save');
    const stopped = all.slice(0, first).filter((d) => d.startsWith('stop'));
    expect(stopped.sort()).toEqual(
      w
        .own()
        .map((a) => `stop ${a.componentName}`)
        .sort(),
    );
    expect(all.slice(first, last + 1)).toHaveLength(3);
  });

  it('is on the server its volume is on, and is put back there', async () => {
    await world();
    await update('d');
    await w.drive();
    await putBack();
    await w.drive();
    const pairs = w.cluster.made
      .filter((o) => o.kind === 'Job')
      .map((job) => w.cluster.wholeOf(job))
      .filter(({ from, to }) => from && to && isKept(from) !== isKept(to));
    // One job holds both, so where one is the other has to be.
    expect(pairs).toHaveLength(6);
  });

  it.each(['is saved', 'is put back'])(
    'is never half there, wherever the worker dies while it %s',
    async (what) => {
      const isSave = what === 'is saved';
      const start = async () => {
        await world();
        if (isSave) return live();
        const before = live();
        await update('d');
        await w.drive();
        write('later');
        return before;
      };
      const honest = () => {
        const { saved, restoring } = data();
        for (const { kept: name } of saved?.volumes ?? []) {
          expect(w.cluster.contents.get(name)).toMatchObject({ isWhole: true });
        }
        if (w.instance.state !== S.READY) return;
        expect(restoring).toBeUndefined();
        expect(kept()).toEqual((saved?.volumes ?? []).map((v) => v.kept));
      };
      await start();
      const calls = w.life.calls;
      await (isSave ? update('d') : putBack());
      await w.drive();
      const total = w.life.calls - calls;
      expect(total).toBeGreaterThan(60);
      for (let n = 1; n <= total; n += 2) {
        const before = await start();
        const savedAt = data().saved?.at;
        await (isSave ? update('d') : putBack());
        w.life.dieAt = w.life.calls + n;
        for (let ended = false, i = 0; !ended && i < 120; i++) {
          ended = await w.executor.advance(INSTANCE).then(
            ({ againInMs }) => againInMs === null,
            () => (w.revive(), false),
          );
          honest();
          // What was saved is never given up while it is put back.
          if (!isSave) expect(data().saved.at).toBe(savedAt);
          w.settleReleases();
        }
        expect([n, w.instance.state]).toEqual([n, S.READY]);
        const { saved } = data();
        const has = isSave
          ? saved.volumes.map((v) => [v.claim, contentOf(v.kept)])
          : Object.entries(live());
        expect([n, Object.fromEntries(has)]).toEqual([n, before]);
      }
    },
    120_000,
  );

  it('is what was saved before until the new one is whole', async () => {
    await world();
    await update('d');
    await w.drive();
    const { saved } = structuredClone(data());
    write('later');
    w.cluster.fails.set('a save', { exitCode: 1 });
    await update('e');
    expect(await w.drive()).toBe(S.FAILED);
    expect(data().saved).toEqual(saved);
    expect(kept()).toEqual(saved.volumes.map((v) => v.kept));
    w.cluster.fails.clear();
    await putBack();
    expect(await w.drive()).toBe(S.READY);
    expect(new Set(Object.values(live()))).toEqual(
      new Set(Object.keys(live()).map((c) => `first on ${c}`)),
    );
  });
});

describe('what cannot be saved', () => {
  const untouched = async (why: RegExp, given: () => void) => {
    await world();
    given();
    const was = { live: live(), running: running() };
    const from = did().length;
    await update('d');
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(/could not be saved, so nothing was/);
    expect(w.instance.lastError).toMatch(why);
    expect(kept()).toEqual([]);
    expect({ live: live(), running: running() }).toEqual(was);
    return did(from);
  };
  const dbClaim = 'data-api-db-c0d3x1-0';

  it.each<[string, RegExp, () => void]>([
    [
      'its server has no room',
      /no room for it.*on the disk of/,
      () => w.cluster.looks.set(dbClaim, 'free=5000'),
    ],
    [
      'the volumes of the instance may not ask for more',
      /no room for it.*make one with a higher limit/,
      () => (w.instance.ceiling = { ...w.instance.ceiling, storageMi: 3080 }),
    ],
    [
      'the cluster holds it to its limits',
      /no room for it within what the volumes/,
      () => (w.cluster.said.noMoreVolumes = true),
    ],
    [
      'nobody can tell how much it is',
      /what it did is not known/,
      () => w.cluster.looks.set(dbClaim, 'files='),
    ],
  ])('is refused before anything stops when %s', async (_how, why, given) => {
    const happened = await untouched(why, given);
    expect(happened.filter((d) => !/^(look|drop flui-saved)/.test(d))).toEqual(
      [],
    );
  });

  it('counts once what a pass that stopped had made already', async () => {
    await world();
    // Three made already fit in it once, and not twice.
    w.instance.ceiling = {
      ...w.instance.ceiling,
      storageMi: 16 * 1024 + 60,
    };
    w.cluster.said.slipsOn = /^flui-saved-.*-v3$/;
    await update('d');
    expect(await w.drive()).toBe(S.READY);
    expect(w.cluster.said.slipsOn).toBeNull();
    expect(kept()).toHaveLength(3);
  });

  it('starts all of it again when a database had not closed its data', async () => {
    const happened = await untouched(/stopped before it had closed/, () => {
      w.cluster.said.notClosed = true;
    });
    expect(happened.filter((d) => d.startsWith('start'))).toHaveLength(
      w.own().length,
    );
  });
});

describe('what was saved and cannot be put back', () => {
  const start = async () => {
    await world();
    await update('d');
    await w.drive();
    write('later');
  };
  const refuses = async (why: RegExp) => {
    const was = { live: live(), running: running(), saved: data().saved };
    const from = did().length;
    await putBack();
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(why);
    expect(w.instance.lastError).toContain('None of its data was touched');
    expect(did(from).filter((d) => !d.startsWith('look'))).toEqual([]);
    expect({ live: live(), running: running(), saved: data().saved }).toEqual(
      was,
    );
  };

  it('leaves all as it is when a part of it is gone', async () => {
    await start();
    w.cluster.objects.delete(`PersistentVolumeClaim/${kept()[1]}`);
    await refuses(/not there any more/);
  });

  it('leaves all as it is when it changed since', async () => {
    await start();
    // As long as it was, and written over.
    w.cluster.contents.get(kept()[0]).has = 'written over';
    await refuses(/not as it was when it was saved/);
  });

  it('leaves all as it is when there is no room for it', async () => {
    await start();
    w.cluster.looks.set(kept()[0], 'free=10');
    await refuses(/no room to put it back/);
  });

  it('counts what goes to make room for it', async () => {
    await start();
    for (const name of kept()) {
      w.cluster.looks.set(name, 'free=10 there=9000');
    }
    await putBack();
    expect(await w.drive()).toBe(S.READY);
  });

  it('goes on where it stopped, with what was saved still there', async () => {
    await start();
    const { saved } = structuredClone(data());
    w.cluster.fails.set('a restore', { exitCode: 1 });
    await putBack();
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    expect(w.instance.lastError).toMatch(/what was saved is still there/);
    expect(w.own().every((a) => a.replicas === 0)).toBe(true);
    expect(data().saved).toEqual(saved);
    w.cluster.fails.clear();
    await w.service.retry(USER, ...at());
    expect(await w.drive()).toBe(S.READY);
    for (const [claim, has] of Object.entries(live())) {
      expect(has).toBe(`first on ${claim}`);
    }
  });
});
