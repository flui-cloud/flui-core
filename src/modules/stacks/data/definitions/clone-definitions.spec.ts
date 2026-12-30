jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import {
  ALICE,
  ANSWERED,
  CloneWorld,
  cloneWorld,
} from '../../testing/clone-world';
import { STACK_ID } from '../../testing/stack-copy-world';
import { NATS_COPY } from '../real/engines/nats.core';

const NATS_LOOK = NATS_COPY.look;
const AT = `@sha256:${'b'.repeat(64)}`;
const NATS = `nats:2.15-alpine${AT}`;
const BAO = `openbao/openbao:2.7${AT}`;
const ORDERS = {
  config: { name: 'ORDERS' },
  consumers: [{ durable_name: 'a' }],
};
const DTO = { name: 'Shop two', ...ANSWERED };
const ASK = { confirm: 'Shop', withoutAnonymization: true, keyId: 'k1' };

let w: CloneWorld;
const original = () =>
  w.tables.apps.find(
    (a) => a.stackId === STACK_ID && a.componentName === 'umami-db',
  );
const copy = () => w.own().find((a) => a.componentName === 'umami-db');
const callsOn = ({ slug }: { slug: string }) =>
  w.brokers.asked.filter((a) => a.endsWith(` ${slug}`));

/** The stack with a server of another kind in the place of its second database. */
const world = (image = NATS, engine = 'nats') => {
  w = cloneWorld();
  w.asking.keys.push({ id: 'k1', userId: ALICE.userId });
  for (const app of w.tables.apps) w.cluster.volumeOf(app);
  const from = original();
  Object.assign(from, {
    imageRef: image,
    sourceConfig: { type: 'docker_image', imageRef: image },
    labels: { ...from.labels, 'flui.cloud/db-engine': engine },
  });
  w.tables.revisions.find((r) => r.applicationId === from.id).imageRef = image;
  w.brokers.setup.readStreams = {
    kept: [ORDERS],
    secret: 1,
    outside: 0,
    heard: [],
  };
};
const make = () => w.service.create(ALICE, w.projectId, STACK_ID, DTO, ASK);
const now = () =>
  w.service.progress(ALICE, w.cloneRow().projectId, w.cloneRow().id);
const setUp = async () =>
  (await now()).steps.filter((s) => s.what === 'definitions');

beforeEach(() => world());

describe('the brokers of a permanent copy with the data of its original', () => {
  it('are set up as those of the original, which is only read, next to it in one space', async () => {
    await make();
    await w.drive();
    expect(w.cloneRow().cloning).toBeNull();
    expect(copy().k8sNamespace).toBe(original().k8sNamespace);
    expect(callsOn(copy())).toEqual([`makeStreams ${copy().slug}`]);
    expect(w.brokers.setup[copy().slug]).toEqual([ORDERS]);
    expect(callsOn(original())).toEqual([`readStreams ${original().slug}`]);
  });

  it('say what stayed behind once the copy is done too, and only to whoever may read its data', async () => {
    await make();
    await w.drive();
    expect(await setUp()).toEqual([
      expect.objectContaining({
        state: 'done',
        log: expect.stringMatching(/^1 stream and 1 durable consumer.*\n1 /),
      }),
    ]);
    w.refuses.add('data:access');
    expect((await setUp())[0].log).toBeNull();
  });

  it('are asked for by whoever asks for the data, who has to be allowed to make a permanent copy', async () => {
    await make();
    expect(w.cloneRow().cloning.dataWanted.definitions).toEqual({
      by: ALICE.userId,
      keyId: 'k1',
    });
    expect(w.dataAccess.into).not.toHaveProperty('instance');
    await w.drive();
    expect(w.asking.to).not.toHaveProperty('instance');
  });

  it('start empty when that is no longer allowed, and the copy is made all the same', async () => {
    await make();
    w.cloneRow().cloning.dataWanted.definitions.keyId = 'revoked since';
    await w.drive();
    expect(w.cloneRow().cloning).toBeNull();
    expect(callsOn(copy())).toEqual([]);
    expect(await setUp()).toEqual([
      expect.objectContaining({
        state: 'failed',
        reason:
          'Whoever asked for this copy may no longer copy data of the original, so it starts empty.',
      }),
    ]);
  });

  it('opens a secrets store without putting anything in it', async () => {
    world(BAO, 'openbao');
    await make();
    await w.drive();
    expect(w.brokers.setup[copy().slug]).toEqual({ example: false });
    expect(callsOn(original())).toEqual([]);
    const plan = await w.service.planWithData(
      ALICE,
      w.projectId,
      STACK_ID,
      DTO,
    );
    const said = plan.creates.find((c) => c.name === 'umami-db').startsWith;
    expect(said).toMatch(/^Empty, opened with keys of its own\. No secrets/);
    expect(JSON.stringify([plan.creates, await setUp()])).not.toMatch(
      /example secret|temporary instance/,
    );
  });

  it('is in the plan, next to the data that is copied', async () => {
    const plan = await w.service.planWithData(
      ALICE,
      w.projectId,
      STACK_ID,
      DTO,
    );
    const says = Object.fromEntries(
      plan.creates.map((c) => [c.name, c.startsWith]),
    );
    expect(says.postgres).toBe('The data of the original.');
    expect(says['umami-db']).toMatch(/^The streams of the original/);
    expect(plan.realData.notes.join()).toMatch(/What is set up in "umami-db"/);
    const without = await w.service.plan(ALICE, w.projectId, STACK_ID, DTO);
    expect(
      without.creates.find((c) => c.name === 'umami-db').startsWith,
    ).not.toMatch(/streams/);
  });

  it('are left as they start in a copy without data', async () => {
    for (const [image, engine] of [
      [NATS, 'nats'],
      [BAO, 'openbao'],
    ]) {
      world(image, engine);
      await w.service.create(ALICE, w.projectId, STACK_ID, DTO);
      await w.drive();
      expect(w.cloneRow().cloning).toBeNull();
      expect(w.brokers.asked).toEqual([]);
      expect(await setUp()).toEqual([]);
    }
  });

  it('are asked for again with the data, by whoever asks then', async () => {
    await make();
    w.asking.gone = true;
    await w.drive();
    expect(w.cloneRow().cloning.state).toBe('failed');
    expect(callsOn(copy())).toEqual([]);
    w.asking.gone = false;
    await w.service.copyDataAgain(ALICE, w.projectId, w.cloneRow().id, {
      ...ASK,
      keyId: undefined,
    });
    expect(w.cloneRow().cloning.dataWanted.definitions).toEqual({
      by: ALICE.userId,
    });
    await w.drive();
    expect(w.brokers.setup[copy().slug]).toEqual([ORDERS]);
  });

  it('are there, once, wherever the worker dies, and the original was only read', async () => {
    await make();
    await w.drive();
    const total = w.life.calls;
    for (let dieAt = 1; dieAt <= total; dieAt += 3) {
      world();
      await make();
      w.life.dieAt = w.life.calls + dieAt;
      for (let i = 0; i < 80 && w.cloneRow().cloning; i++) {
        try {
          await w.drive();
        } catch {
          w.revive();
        }
      }
      expect([dieAt, w.cloneRow().cloning]).toEqual([dieAt, null]);
      expect([dieAt, w.brokers.setup[copy().slug]]).toEqual([dieAt, [ORDERS]]);
      expect([dieAt, (await setUp()).map((s) => s.state)]).toEqual([
        dieAt,
        ['done'],
      ]);
      expect(callsOn(original()).filter((c) => !c.startsWith('read'))).toEqual(
        [],
      );
    }
  });
});

describe('a permanent copy that is given the messages too', () => {
  const chosen = (confirm?: 'messages') => [
    { component: 'postgres', use: 'copy' as const },
    {
      component: 'umami-db',
      use: 'copy' as const,
      ...(confirm && { confirm }),
    },
  ];
  const kept = {
    name: 'ORDERS',
    config: { storage: 'file', subjects: ['orders.>'] },
    state: { messages: 7, bytes: 900 },
  };
  let looked: jest.SpyInstance;
  beforeEach(() => {
    for (const { mountPath } of original().volumes) {
      w.cluster.answers.set(mountPath, 1e12);
    }
    looked = jest.spyOn(NATS_COPY, 'look').mockImplementation(() =>
      NATS_LOOK({
        ask: async () =>
          JSON.stringify({
            account_details: [{ name: '$G', stream_detail: [kept] }],
          }),
        env: new Map(),
        port: 4222,
      }),
    );
  });
  afterEach(() => looked.mockRestore());

  it('says so in the plan, and that it may do their work again', async () => {
    const { creates, realData } = await w.service.planWithData(
      ALICE,
      w.projectId,
      STACK_ID,
      { ...DTO, databases: chosen() } as never,
    );
    expect(creates.find((c) => c.name === 'umami-db').startsWith).toContain(
      'with its messages',
    );
    const said = realData.notes.join('\n');
    expect(said).toContain('it has 7 messages in 1 stream');
    expect(said).toMatch(/email is sent, charges are made/);
    expect(said).not.toContain('without messages');
  });

  it('is asked for by name each time, also when it stopped and is tried again', async () => {
    const asked = (databases: ReturnType<typeof chosen>) =>
      w.service.create(ALICE, w.projectId, STACK_ID, DTO, {
        ...ASK,
        databases,
      });
    await expect(asked(chosen())).rejects.toThrow('confirm: "messages"');
    w.cluster.fails.set('/flui/copy.py', { exitCode: 4 });
    const { stackId, projectId } = await asked(chosen('messages'));
    await w.drive();
    expect(w.cloneRow().cloning.realData.databases).toEqual(chosen());
    expect(w.cloneRow().cloning.error).toContain('code 4');
    w.cluster.fails.clear();
    const again = (databases?: ReturnType<typeof chosen>) =>
      w.service.copyDataAgain(ALICE, projectId, stackId, {
        ...ASK,
        databases,
      });
    await expect(again()).rejects.toThrow('confirm: "messages"');
    await again(chosen('messages'));
    await w.drive();
    expect(w.cloneRow().cloning?.error).toBeUndefined();
    expect(callsOn(original()).every((c) => c.startsWith('read'))).toBe(true);
  });
});
