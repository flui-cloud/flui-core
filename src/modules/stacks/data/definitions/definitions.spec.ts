jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { Logger } from '@nestjs/common';
import { StackInstanceState as S } from '../../core/stack-instance-state.core';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../../testing/executor-world';
import type { InstanceData } from '../instance-data.core';
import { NothingCame } from './definitions.core';

const USER = { userId: REQUESTER } as never;
const NATS = 'nats:2.15-alpine';
const ORDERS = {
  config: { name: 'ORDERS' },
  consumers: [{ durable_name: 'a' }],
};

let w: ExecutorWorld;
const runs = () =>
  (w.instance as unknown as { data: InstanceData }).data.runs.filter(
    (r) => r.kind === 'definitions',
  );
const copy = () => w.appOf('umami-db');
const original = () =>
  w.tables.apps.find((a) => !a.stackInstanceId && a.imageRef === NATS);
const callsOn = (slug: string) =>
  w.brokers.asked.filter((a) => a.endsWith(` ${slug}`));

/** A stack whose second database is a NATS server instead. */
const world = async (asked = true, image = NATS) => {
  w = await executorWorld();
  w.recordOtherwise(({ components }) => {
    const component = components.find((c) => c.name.endsWith('umami-db'));
    component.image.ref = image;
    Object.assign(component.configuration, {
      labels: { 'flui.cloud/db-engine': 'nats' },
    });
    Object.assign(
      w.tables.apps.find((a) => a.id === component.applicationId),
      { imageRef: image, status: 'running' },
    );
  });
  Object.assign(w.instance, {
    dataWanted: asked ? { definitions: { by: REQUESTER } } : {},
  });
  w.brokers.setup.readStreams = {
    kept: [ORDERS],
    secret: 1,
    outside: 0,
    heard: [],
  };
};

describe('how a broker of the original is set up', () => {
  it('comes along once, before what needs it, and it is said what stayed behind', async () => {
    await world();
    expect(await w.drive()).toBe(S.READY);
    expect(w.brokers.setup[copy().slug]).toEqual([ORDERS]);
    expect(callsOn(original().slug)).toEqual([
      `readStreams ${original().slug}`,
    ]);
    expect(runs()).toEqual([
      expect.objectContaining({
        state: 'done',
        log: expect.stringMatching(/^1 stream and 1 durable consumer.*\n1 /),
      }),
    ]);
  });

  it('says by name which stream of the original heard that it was read', async () => {
    await world();
    const heard = ['AUDIT', 'ALL'];
    Object.assign(w.brokers.setup.readStreams, { heard });
    expect(await w.drive()).toBe(S.READY);
    expect(runs()[0].log).toContain(
      'Reading them left a few notices of NATS itself in "AUDIT", "ALL" of the original, which keep them.',
    );
  });

  it('stays behind for whoever did not ask or may not copy', async () => {
    await world(false);
    expect(await w.drive()).toBe(S.READY);
    expect(w.brokers.asked).toEqual([]);
  });

  it('stays behind when whoever asked may no longer copy, and the instance is there all the same', async () => {
    await world();
    w.access.refuses.add('data:copy');
    expect(await w.drive()).toBe(S.READY);
    expect(w.brokers.asked).toEqual([]);
    expect(runs()).toEqual([
      expect.objectContaining({
        state: 'failed',
        reason: expect.stringContaining('may no longer copy'),
      }),
    ]);
  });

  it('is not waited for when the original is stopped', async () => {
    await world();
    original().status = 'stopped' as never;
    expect(await w.drive()).toBe(S.READY);
    expect(w.brokers.asked).toEqual([]);
    expect(runs()[0].reason).toContain('The original is not running');
  });

  it('is never read of a version that was not proven', async () => {
    await world(true, 'nats:2.9');
    expect(await w.drive()).toBe(S.READY);
    expect(w.brokers.asked).toEqual([]);
    expect(runs()).toEqual([]);
  });

  it('says nothing of what a server answered, not even in the log', async () => {
    await world();
    const logged = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    w.brokers.setup.makeStreams = Object.assign(new Error('bad hunter22'), {
      response: { status: 400, data: 'hunter22' },
    });
    expect(await w.drive()).toBe(S.READY);
    const said = logged.mock.calls.join();
    logged.mockRestore();
    expect(said).toContain('HTTP 400');
    expect(said + JSON.stringify(w.instance)).not.toContain('hunter22');
    expect(runs()[0]).toMatchObject({ state: 'failed', optional: true });
  });

  it.each([
    [11, 'done'],
    [20, 'failed'],
  ])(
    'is tried twelve times, however long nothing ran in between: after %s failures it is %s',
    async (failures, state) => {
      await world();
      let asked = 0;
      Object.defineProperty(w.brokers.setup, 'makeStreams', {
        get: () => {
          runs()[0].startedAt = new Date(0).toISOString();
          return ++asked > failures ? null : new Error('gone');
        },
      });
      expect(await w.drive()).toBe(S.READY);
      expect(asked).toBe(12);
      expect(runs()[0].state).toBe(state);
    },
  );

  it('stays as it is when saved data is put back, whatever the original is by then', async () => {
    await world();
    await w.drive();
    const { projectId } = w.instance;
    w.tables.builds.push({
      id: 'build-d',
      applicationId: w.api.id,
      status: 'COMPLETED',
      commitSha: 'd'.repeat(40),
      imageRef: 'ghcr.io/acme/shop:d',
      imageDigest: w.digest('d'),
      createdAt: new Date(),
    } as never);
    await w.service.update(
      USER,
      projectId,
      INSTANCE,
      [{ component: 'api', from: 'artifact', ref: w.digest('d') }],
      { saveData: true },
    );
    expect(await w.drive()).toBe(S.READY);
    w.brokers.asked.length = 0;
    const [before] = runs();
    await w.service.restoreSavedData(USER, projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    expect(w.brokers.asked).toEqual([]);
    expect(runs()).toEqual([before]);
  });

  it('has the connectors a Kafka keeps for another when its saved data is put back', async () => {
    w = await executorWorld();
    const become = {
      'umami-db': ['kafka:4.4.0', { 'flui.cloud/db-engine': 'kafka' }],
      'umami-umami': [
        'debezium:3.7.1.Final',
        { 'flui.cloud/catalog-app': 'debezium' },
      ],
    } as const;
    w.recordOtherwise(({ components }) => {
      for (const [name, [image, labels]] of Object.entries(become)) {
        const component = components.find((c) => c.name.endsWith(name));
        component.image.ref = image;
        Object.assign(component.configuration, { labels });
        Object.assign(
          w.tables.apps.find((a) => a.id === component.applicationId),
          { imageRef: image, status: 'running' },
        );
      }
    });
    Object.assign(w.instance, {
      dataWanted: { definitions: { by: REQUESTER } },
    });
    w.brokers.setup.readTopics = [];
    w.brokers.setup.readConnectors = [];
    expect(await w.drive()).toBe(S.READY);
    const before = runs();
    expect(before.map((r) => r.label)).toHaveLength(2);
    const { projectId } = w.instance;
    w.tables.builds.push({
      id: 'build-d',
      applicationId: w.api.id,
      status: 'COMPLETED',
      commitSha: 'd'.repeat(40),
      imageRef: 'ghcr.io/acme/shop:d',
      imageDigest: w.digest('d'),
      createdAt: new Date(),
    } as never);
    await w.service.update(
      USER,
      projectId,
      INSTANCE,
      [{ component: 'api', from: 'artifact', ref: w.digest('d') }],
      { saveData: true },
    );
    expect(await w.drive()).toBe(S.READY);
    w.brokers.asked.length = 0;
    // By then the original may be gone, and nothing of it is needed.
    for (const app of w.tables.apps) {
      if (!app.stackInstanceId) app.status = 'stopped' as never;
    }
    await w.service.restoreSavedData(USER, projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    expect(w.brokers.asked).toEqual([]);
    expect(runs()).toEqual(before);
  });

  it('starts empty, and says why, when there is too much of it', async () => {
    await world();
    w.brokers.setup.readStreams = new NothingCame('There are too many.');
    expect(await w.drive()).toBe(S.READY);
    expect(callsOn(copy().slug)).toEqual([]);
    expect(runs()[0]).toMatchObject({
      state: 'failed',
      reason: 'There are too many.',
    });
  });

  it('is set up again with data made from nothing', async () => {
    await world();
    await w.drive();
    w.brokers.asked.length = 0;
    await w.service.recreateData(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    expect(callsOn(copy().slug)).toEqual([`makeStreams ${copy().slug}`]);
  });

  it('is there, once, wherever the worker dies', async () => {
    await world();
    await w.drive();
    const total = w.life.calls;
    for (let dieAt = 1; dieAt <= total; dieAt++) {
      await world();
      w.life.dieAt = dieAt;
      let state: S | null = null;
      for (let i = 0; i < 80 && state === null; i++) {
        try {
          state = await w.drive();
        } catch {
          w.revive();
        }
      }
      expect([dieAt, state]).toEqual([dieAt, S.READY]);
      expect([dieAt, w.brokers.setup[copy().slug]]).toEqual([dieAt, [ORDERS]]);
      expect([dieAt, runs().map((r) => r.state)]).toEqual([dieAt, ['done']]);
      expect(
        callsOn(original().slug).filter((c) => !c.startsWith('read')),
      ).toEqual([]);
    }
  });

  it('is asked for only by a person who may copy the data, on the same cluster', async () => {
    await world();
    let snapshot: Parameters<typeof w.definitions.askOf>[1];
    w.recordOtherwise((recorded) => (snapshot = recorded));
    const to = { projectId: w.instance.projectId, clusterId: 'c1' };
    const asked = (user: object = {}, where = to) =>
      w.definitions.askOf(
        { userId: REQUESTER, ...user } as never,
        snapshot,
        where,
        'k1',
      );
    expect(await asked()).toEqual({ by: REQUESTER, keyId: 'k1' });
    expect(await asked({ temporaryInstancesOnly: true })).toBeUndefined();
    expect(await asked({}, { ...to, clusterId: 'c2' })).toBeUndefined();
    w.access.refuses.add('data:copy');
    expect(await asked()).toBeUndefined();
    const why = await w.definitions.withheld(USER, snapshot, to);
    expect([...why.values()]).toEqual(['permission']);
  });
});
