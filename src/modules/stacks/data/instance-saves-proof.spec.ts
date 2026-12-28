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
import { seal } from '../testing/stack-copy-world';
import type { InstanceData } from './instance-data.core';

const USER = { userId: REQUESTER } as never;
const FLUI_YAML = `apiVersion: flui.cloud/v1beta1
kind: Application
metadata:
  name: api
deploy:
  port: 3000
`;

let w: ExecutorWorld;
const data = () => (w.instance as unknown as { data: InstanceData }).data;
const at = () => [w.instance.projectId, INSTANCE] as const;
const isKept = (claim: string) => claim.startsWith('flui-saved-');
const claims = (kept: boolean) =>
  [...w.cluster.contents.keys()].filter((c) => isKept(c) === kept).sort();
const times = (kept: boolean) => [
  ...new Set(
    claims(kept).map((c) => w.cluster.contents.get(c).has.split(' on ')[0]),
  ),
];
const write = (what: string) => {
  for (const c of claims(false)) {
    w.cluster.contents.get(c).has = `${what} on ${c}`;
  }
};
const did = (from = 0) => w.cluster.happened.slice(from);
const count = (what: string, from = 0) =>
  did(from).filter((d) => d.startsWith(what)).length;
const update = async (letter: string) => {
  w.tables.builds.push({
    id: `build-${letter}`,
    applicationId: w.api.id,
    status: 'COMPLETED',
    commitSha: letter.repeat(40),
    imageRef: `ghcr.io/acme/shop:${letter}`,
    imageDigest: w.digest(letter),
    createdAt: new Date(),
  } as never);
  const to = { component: 'api', from: 'artifact', ref: w.digest(letter) };
  await w.service.update(USER, ...at(), [to] as never, { saveData: true });
};
const putBack = () => w.service.restoreSavedData(USER, ...at());
/** Passes until one of them has done this, with what it began still going. */
const until = async (what: string, from: number) => {
  for (let i = 0; i < 60; i++) {
    await w.executor.advance(INSTANCE);
    if (count(what, from)) return;
    w.settleReleases();
  }
  throw new Error(`Never: ${what}`);
};

/** What is told right before the first of it is stopped. */
const atFirstStop = <T>(tell: () => Promise<T>): T[] => {
  const told: T[] = [];
  const { stop } = w.management;
  w.management.stop = async (id: string) => {
    if (!told.length) told.push(await tell());
    return stop(id);
  };
  return told;
};

beforeEach(async () => {
  w = await executorWorld();
  w.cluster.files['flui.yaml'] = FLUI_YAML;
  w.recordOtherwise(({ components }) => {
    Object.assign(components.find((c) => c.name === 'api').configuration, {
      volumes: [{ name: 'files', mountPath: '/files', size: '1Gi' }],
    });
  });
  expect(await w.drive()).toBe(S.READY);
  write('first');
});

describe('a save is only what was read again and is the same', () => {
  const second = async () => {
    await update('d');
    expect(await w.drive()).toBe(S.READY);
    const saved = structuredClone(data().saved);
    write('second');
    return saved;
  };

  it('waits for an output that cannot be read, and the one before stays', async () => {
    const saved = await second();
    const from = did().length;
    await update('e');
    await until('save', from);
    w.cluster.said.noLogs = true;
    w.settleReleases();
    for (let i = 0; i < 3; i++) {
      await w.executor.advance(INSTANCE).catch(() => undefined);
      w.settleReleases();
    }
    expect(data().saved).toEqual(saved);
    expect(saved.volumes.every((v) => claims(true).includes(v.kept))).toBe(
      true,
    );
    w.cluster.said.noLogs = false;
    w.revive();
    expect(await w.drive()).toBe(S.READY);
    expect(times(true)).toEqual(['second']);
    write('third');
    await putBack();
    expect(await w.drive()).toBe(S.READY);
    expect(times(false)).toEqual(['second']);
  });

  it('is told apart from a secret that has the same numbers in it', async () => {
    w.appOf('api').env = [
      { name: 'PIN', value: seal('1000'), secret: true },
    ] as never;
    await update('d');
    expect(await w.drive()).toBe(S.READY);
    for (const volume of data().saved.volumes) {
      expect(volume).toMatchObject({ files: 3, bytes: 1000 });
      expect(volume.sum).toMatch(/^[0-9a-f]{64}$/);
    }
    write('second');
    await putBack();
    expect(await w.drive()).toBe(S.READY);
    expect(times(false)).toEqual(['first']);
  });

  it.each(['save', 'look'])(
    'is none when a %s ends well and does not say what is there',
    async (kind) => {
      const saved = await second();
      w.cluster.said.saysNothing = kind;
      await update('e');
      expect(await w.drive()).toBe(S.FAILED);
      expect(w.instance.lastError).toMatch(/could not be saved, so nothing/);
      expect(data().saved).toEqual(saved);
      expect(times(true)).toEqual(['first']);
      expect(claims(true)).toHaveLength(3);
    },
  );

  it('is none when what is kept is not what was there, to the last byte', async () => {
    const saved = await second();
    const from = did().length;
    await update('e');
    await until('save', from);
    w.settleReleases();
    // As many files, as large, with something else in them.
    const [now] = claims(true).filter(
      (c) => !saved.volumes.some((v) => v.kept === c),
    );
    w.cluster.contents.get(now).has = 'something else';
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(/not what was there/);
    expect(data().saved).toEqual(saved);
    expect(claims(true)).toEqual(saved.volumes.map((v) => v.kept).sort());
  });
});

describe('something that starts while the data is copied', () => {
  it.each([true, false])(
    'has all of it copied again once it is stopped, gone by then: %s',
    async (isGone) => {
      const from = did().length;
      await update('d');
      await until('save', from);
      w.startBehind('api-db', { isGone });
      write('while it was copied');
      expect(await w.drive()).toBe(S.READY);
      expect(times(true)).toEqual(['while it was copied']);
      expect(count('save', from)).toBeGreaterThan(3);
      expect(w.pods.get(w.appOf('api-db').id) ?? []).toEqual([]);
    },
  );

  it('is no save when it never stops', async () => {
    const from = did().length;
    await update('d');
    let copied = 0;
    for (let i = 0; i < 120; i++) {
      const { againInMs } = await w.executor.advance(INSTANCE);
      if (againInMs === null) break;
      if (count('save', from) > copied) {
        copied = count('save', from);
        w.startBehind('api-db', { isGone: true });
      }
      w.settleReleases();
    }
    expect(w.instance.state).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(/Something started a part of it/);
    expect(claims(true)).toEqual([]);
    expect(w.own().every((a) => a.replicas > 0)).toBe(true);
  });

  it('is stopped while it is put back, and all of it is put back again', async () => {
    await update('d');
    expect(await w.drive()).toBe(S.READY);
    write('second');
    const from = did().length;
    await putBack();
    await until('restore', from);
    w.startBehind('api-db');
    w.settleReleases();
    w.cluster.contents.get(claims(false)[0]).has = 'written by what started';
    expect(await w.drive()).toBe(S.READY);
    expect(times(false)).toEqual(['first']);
    expect(count('restore', from)).toBeGreaterThan(3);
  });
});

describe('how long a save stops everything', () => {
  const GI = 1024 ** 3;

  it('is said before it does, and of putting it back once it is saved', async () => {
    const all = [1, 2, 3].map((i) => `flui-saved-2-v${i}`);
    for (const c of [...claims(false), ...all]) {
      w.cluster.looks.set(c, `bytes=${3 * GI} fills=${3 * GI}`);
    }
    const seen = async () => (await w.service.get(USER, ...at())).data;
    expect(await seen()).toMatchObject({
      saveMinutes: null,
      restoreMinutes: null,
    });
    w.instance.ceiling = { ...w.instance.ceiling, storageMi: 40 * 1024 };
    const told = atFirstStop(async () => (await seen()).saveMinutes);
    const from = did().length;
    await update('d');
    await until('save', from);
    const { saveMinutes } = await seen();
    expect(saveMinutes).toBeGreaterThan(4);
    expect(told).toEqual([saveMinutes]);
    const { attempt } = await w.service.get(USER, ...at());
    expect(attempt.waitingFor.join()).toContain(
      `everything stopped for about ${saveMinutes} minutes`,
    );
    expect(await w.drive()).toBe(S.READY);
    const { restoreMinutes } = await seen();
    expect(restoreMinutes).toBeGreaterThan(1);
    expect(restoreMinutes).toBeLessThan(saveMinutes);
  });

  it.each([
    ['much of it', `bytes=${200 * GI} fills=${200 * GI}`],
    ['files that are far larger than what is in them', `holes=${900 * GI}`],
    ['large files written here and there', 'pieces=60000'],
    ['very many files', 'files=20000000'],
  ])(
    'is refused before anything stops when it is too long: %s',
    async (_, how) => {
      for (const c of claims(false))
        w.cluster.looks.set(c, `${how} free=${9e15}`);
      w.instance.ceiling = { ...w.instance.ceiling, storageMi: 1e9 };
      const from = did().length;
      await update('d');
      expect(await w.drive()).toBe(S.FAILED);
      expect(w.instance.lastError).toMatch(
        /could not be saved, so nothing was.*stopped for about \d+ minutes.*60 is the most/,
      );
      expect(did(from).filter((d) => !/^(look|drop flui)/.test(d))).toEqual([]);
      const { saveMinutes } = (await w.service.get(USER, ...at())).data;
      expect(saveMinutes).toBeGreaterThan(60);
    },
  );
});

describe('what was saved', () => {
  it('by an earlier Flui is said to be none, and nothing is touched for it', async () => {
    Object.assign(data(), {
      saved: { at: '2026-01-01T00:00:00Z', dumps: [{ file: 'a.sql' }] },
    });
    const from = did().length;
    await expect(putBack()).rejects.toMatchObject({
      response: {
        code: 'STACK_INSTANCE_NOTHING_SAVED',
        message: expect.stringMatching(/earlier version of Flui/),
      },
    });
    expect((await w.service.get(USER, ...at())).data.savedAt).toBeNull();
    await update('d');
    expect(await w.drive()).toBe(S.READY);
    expect(count('drop data', from)).toBe(0);
    expect(data().saved.volumes).toHaveLength(3);
  });

  it('says whose files have attributes that are not kept', async () => {
    const notKept = async () =>
      (await w.service.get(USER, ...at())).data.notKept.join(' ');
    const claim = claims(false).find((c) => c.includes('api-db'));
    w.cluster.looks.set(claim, 'attributes=2');
    expect(await notKept()).toMatch(/not checked yet/);
    const told = atFirstStop(notKept);
    await update('d');
    expect(await w.drive()).toBe(S.READY);
    expect(told).toEqual([
      expect.stringMatching(/files of "api-db" have extended attr/),
    ]);
    expect(told[0]).not.toContain('not checked yet');
    expect(await notKept()).toMatch(/files of "api-db" have extended attr/);
    // What was saved goes on without them, whatever the data is now.
    w.cluster.looks.clear();
    await w.service.recreateData(USER, ...at());
    expect(await w.drive()).toBe(S.READY);
    expect(await notKept()).toMatch(/files of "api-db" have extended attr/);
  });

  it('is measured by what its files take, and not by how long they say they are', async () => {
    const all = [1, 2, 3].map((i) => `flui-saved-2-v${i}`);
    for (const c of [...claims(false), ...all]) {
      w.cluster.looks.set(c, `bytes=${9 * 1024 ** 3} holes=${8 * 1024 ** 3}`);
    }
    await update('d');
    expect(await w.drive()).toBe(S.READY);
  });

  it('comes back only where there is room for both, which is known before the old goes', async () => {
    for (const c of claims(false)) {
      w.cluster.looks.set(c, `blocks=${2 * 1024 ** 3} fills=${2 * 1024 ** 3}`);
    }
    w.instance.ceiling = { ...w.instance.ceiling, storageMi: 40 * 1024 };
    await update('d');
    expect(await w.drive()).toBe(S.READY);
    write('second');
    w.instance.ceiling = {
      ...w.instance.ceiling,
      storageMi: 10 * 1024,
      diskMustHold: true,
    } as never;
    const from = did().length;
    await putBack();
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(/its volumes may hold 10/);
    expect(did(from).filter((d) => !d.startsWith('look'))).toEqual([]);
    expect(times(false)).toEqual(['second']);
  });
});
