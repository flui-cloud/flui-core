jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ConflictException } from '@nestjs/common';
import {
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../testing/executor-world';

const USER = { userId: REQUESTER } as never;
const code = (value: string) => ({ response: { code: value } });

/** The instance ready, everything running, as made by the real executor. */
async function readyWorld(): Promise<ExecutorWorld> {
  const w = await executorWorld();
  await w.drive();
  for (const app of w.own()) app.replicas ||= 1;
  w.jobs.length = 0;
  w.cluster.happened.length = 0;
  w.released.length = 0;
  return w;
}
const project = (w: ExecutorWorld) => w.instance.projectId;
const asleep = async (w: ExecutorWorld) => {
  await w.sleep.sleep(USER, project(w), INSTANCE);
  expect(await w.drive()).toBe(S.ASLEEP);
  w.cluster.happened.length = 0;
};
const copies = (w: ExecutorWorld) =>
  Object.fromEntries(w.own().map((a) => [a.componentName, a.replicas]));
/** What the stack runs: `api` declares scaling, from two copies. */
const ALL = { api: 2, 'api-db': 1, 'umami-db': 1, 'umami-umami': 1 };
const attemptOf = (w: ExecutorWorld) => w.attemptsOf().at(-1);

describe('a temporary instance put to sleep', () => {
  let w: ExecutorWorld;
  beforeEach(async () => {
    w = await readyWorld();
  });

  it('stops everything, what uses a database before the database', async () => {
    await w.sleep.sleep(USER, project(w), INSTANCE);
    expect(w.instance).toMatchObject({ state: S.ASLEEP, generation: 2 });
    expect(w.jobs).toHaveLength(1);
    expect(await w.drive()).toBe(S.ASLEEP);
    const at = (name: string) => w.cluster.happened.indexOf(`stop ${name}`);
    expect(at('api')).toBeGreaterThan(-1);
    expect(at('api')).toBeLessThan(at('umami-umami'));
    expect(at('umami-umami')).toBeLessThan(at('umami-db'));
    expect(at('api')).toBeLessThan(at('api-db'));
    expect(Object.values(copies(w))).toEqual([0, 0, 0, 0]);
    expect(w.own().every((a) => a.status === 'stopped')).toBe(true);
    expect(w.instance.asleep).toMatchObject({ by: 'person', down: true });
    // Nothing of the source stops.
    expect(w.api.status).toBe('running');
  });

  it('waits for what still runs before it stops what that needs', async () => {
    const api = w.appOf('api');
    w.standing.set(api.id, 'stopping');
    await w.sleep.sleep(USER, project(w), INSTANCE);
    for (let i = 0; i < 4; i++) await w.executor.advance(INSTANCE);
    expect(w.cluster.happened).toEqual(['stop api']);
    expect(w.instance.asleep.down).toBeUndefined();
    w.standing.clear();
    await w.drive();
    expect(w.instance.asleep.down).toBe(true);
  });

  it('stops again what the end of a copy started, though its record says none', async () => {
    const api = w.appOf('api');
    api.replicas = 0;
    w.standing.set(api.id, 'given_back');
    await w.sleep.sleep(USER, project(w), INSTANCE);
    await w.executor.advance(INSTANCE);
    expect(w.cluster.happened).toContain('stop api');
    expect(w.instance.asleep.down).toBeUndefined();
  });

  it('sleeps once when asked twice, and starts again only what ran', async () => {
    await w.management.stop(w.appOf('umami-umami').id);
    w.appOf('api').replicas = 3;
    await asleep(w);
    await w.sleep.sleep(USER, project(w), INSTANCE);
    expect(w.instance.generation).toBe(2);
    await w.sleep.wake(USER, project(w), INSTANCE);
    expect(w.instance.state).toBe(S.PREPARING);
    expect(await w.drive()).toBe(S.READY);
    expect(copies(w)).toEqual({
      api: 3,
      'api-db': 1,
      'umami-db': 1,
      'umami-umami': 0,
    });
    expect(w.instance.asleep).toBeNull();
    expect(attemptOf(w)).toMatchObject({ status: OperationStatus.COMPLETED });
    // The same releases, on the same data: nothing is made or released again.
    expect(w.released).toEqual([]);
    expect(w.cluster.happened.filter((h) => !h.startsWith('start'))).toEqual(
      [],
    );
    const at = (name: string) => w.cluster.happened.indexOf(`start ${name}`);
    expect(at('api-db')).toBeLessThan(at('api'));
  });

  it('switches the scheduled jobs that are on off, and on again', async () => {
    const api = w.appOf('api');
    w.tables.jobs.find((j) => j.applicationId === api.id).enabled = true;
    await asleep(w);
    expect([...w.suspended]).toEqual([['api-c0d3x1-nightly', true]]);
    await w.sleep.wake(USER, project(w), INSTANCE);
    await w.drive();
    expect([...w.suspended]).toEqual([['api-c0d3x1-nightly', false]]);
    expect(w.tables.jobs.find((j) => j.applicationId === api.id).enabled).toBe(
      true,
    );
  });

  it('gives declared scaling and the pooler back', async () => {
    const [api, db] = [w.appOf('api'), w.appOf('api-db')];
    const scaling = { enabled: true, minReplicas: 2, maxReplicas: 5 };
    Object.assign(api, { replicas: 2, scaling });
    db.pooler = { enabled: true } as never;
    await asleep(w);
    expect(w.scaled).toEqual([`${db.slug}-pooler 0`]);
    await w.sleep.wake(USER, project(w), INSTANCE);
    await w.drive();
    expect(w.scaled[1]).toBe(`${db.slug}-pooler 1`);
    expect(w.autoscaled).toEqual(['api']);
    expect(w.appOf('api')).toMatchObject({ replicas: 2, scaling });
  });

  it.each([
    [S.PREPARING, 'STACK_INSTANCE_NOT_READY'],
    [S.FAILED, 'STACK_INSTANCE_NOT_READY'],
    [S.NEEDS_CHECK, 'STACK_INSTANCE_NOT_READY'],
    [S.REMOVING, 'STACK_INSTANCE_LEAVING'],
  ])('is refused while %s', async (state, reason) => {
    w.instance.state = state;
    await expect(
      w.sleep.sleep(USER, project(w), INSTANCE),
    ).rejects.toMatchObject(code(reason));
    expect(w.instance.generation).toBe(1);
  });

  it.each([
    OperationType.DEPLOY_APPLICATION,
    OperationType.APP_BACKUP_CREATE,
    OperationType.APP_SNAPSHOT_CREATE,
  ])('is refused during %s on one of its applications', async (type) => {
    await w.ops.save(
      w.ops.create({
        operationType: type,
        status: OperationStatus.IN_PROGRESS,
        resourceId: w.appOf('api').id,
      } as never),
    );
    await expect(
      w.sleep.sleep(USER, project(w), INSTANCE),
    ).rejects.toMatchObject(code('STACK_INSTANCE_BUSY'));
    expect(w.instance.state).toBe(S.READY);
  });

  it('asks for the permission to change it', async () => {
    w.access.refuses.add('update');
    await expect(w.sleep.sleep(USER, project(w), INSTANCE)).rejects.toThrow(
      'Not allowed to update',
    );
    await expect(w.sleep.wake(USER, project(w), INSTANCE)).rejects.toThrow(
      'Not allowed to update',
    );
  });

  it('refuses what needs it running, and says to wake it', async () => {
    await asleep(w);
    const refused = code('STACK_INSTANCE_ASLEEP');
    const at = [USER, project(w), INSTANCE] as const;
    await expect(w.service.retry(...at)).rejects.toMatchObject(refused);
    await expect(w.service.recreateData(...at)).rejects.toMatchObject(refused);
    await expect(
      w.service.update(...at, [
        { component: 'api', from: 'branch', ref: 'main' },
      ]),
    ).rejects.toMatchObject(refused);
    await w.service.extend(...at, new Date(Date.now() + 3_600_000));
    expect(w.instance.state).toBe(S.ASLEEP);
    await w.sleep.wake(...at);
    await expect(w.service.recreateData(...at)).rejects.toMatchObject(
      code('STACK_INSTANCE_BUSY'),
    );
  });

  it('goes away at its end while it sleeps, or when somebody removes it', async () => {
    await asleep(w);
    w.instance.expiresAt = new Date(Date.now() - 1);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.REMOVING);
    await expect(
      w.sleep.wake(USER, project(w), INSTANCE),
    ).rejects.toMatchObject(code('STACK_INSTANCE_LEAVING'));
    expect(await w.drive()).toBe(S.REMOVED);
    expect(w.own()).toEqual([]);

    const other = await readyWorld();
    await asleep(other);
    await other.service.remove(USER, project(other), INSTANCE);
    expect(await other.drive()).toBe(S.REMOVED);
  });
});

describe('waking a temporary instance', () => {
  let w: ExecutorWorld;
  beforeEach(async () => {
    w = await readyWorld();
    await asleep(w);
  });
  const visit = (wakes = true) =>
    w.visits.visited({ stackInstanceId: INSTANCE }, { wakes });

  it('starts once when two visit it together', async () => {
    expect(await Promise.all([visit(), visit()])).toEqual([
      'starting',
      'starting',
    ]);
    expect(w.instance.generation).toBe(3);
    expect(await visit()).toBe('starting');
    expect(await w.drive()).toBe(S.READY);
    expect(await visit()).toBe('open');
    const starts = w.cluster.happened.filter((h) => h.startsWith('start'));
    expect(starts).toHaveLength(new Set(starts).size);
    expect(starts).toHaveLength(4);
  });

  it('is not woken by a page left open, nor by an address of something else', async () => {
    expect(await visit(false)).toBe('asleep');
    expect(w.instance.state).toBe(S.ASLEEP);
    expect(
      await w.visits.visited({ stackInstanceId: null }, { wakes: true }),
    ).toBe('open');
    expect(await w.visits.visited(null, { wakes: true })).toBe('open');
  });

  it('stays asleep without room, says why, and is not asked at every visit', async () => {
    const refuse = jest.fn(async () => {
      throw new ConflictException({ message: 'No room: 200m of CPU free.' });
    });
    w.admission.assertRoomAgain = refuse;
    expect(await Promise.all([visit(), visit()])).toEqual([
      'no_room',
      'no_room',
    ]);
    expect(await visit()).toBe('no_room');
    expect(refuse).toHaveBeenCalledTimes(2);
    expect(w.instance).toMatchObject({
      state: S.ASLEEP,
      lastError: 'It could not be woken: No room: 200m of CPU free.',
    });
    w.admission.assertRoomAgain = async () => undefined;
    await w.sleep.wake(USER, project(w), INSTANCE);
    expect(w.instance.lastError).toBeNull();
    expect(await w.drive()).toBe(S.READY);
  });

  it('goes back to sleep when the room it was told of never came', async () => {
    const api = w.appOf('api');
    w.standing.set(api.id, 'no_room');
    await visit();
    for (let i = 0; i < 6; i++) await w.executor.advance(INSTANCE);
    expect(w.instance.state).toBe(S.PREPARING);
    expect(attemptOf(w).metadata.waitingFor).toEqual(['api']);
    attemptOf(w).createdAt = new Date(Date.now() - 16 * 60_000);
    w.standing.set(api.id, 'no_room');
    expect(await w.drive()).toBe(S.ASLEEP);
    expect(w.instance.lastError).toMatch(/no room .* went back to sleep/);
    expect(attemptOf(w).status).toBe(OperationStatus.FAILED);
    expect(Object.values(copies(w))).toEqual([0, 0, 0, 0]);
    w.standing.clear();
    // A page left open would otherwise start and stop its databases for ever.
    expect(await visit()).toBe('no_room');
    expect(w.instance.state).toBe(S.ASLEEP);
    w.instance.asleep.gaveUpAt = new Date(
      Date.now() - 16 * 60_000,
    ).toISOString();
    await visit();
    expect(await w.drive()).toBe(S.READY);
    expect(copies(w)).toEqual(ALL);
  });

  it('goes back to sleep when the cluster stays silent', async () => {
    await visit();
    w.life.silent = true;
    expect((await w.executor.advance(INSTANCE)).againInMs).toBe(30_000);
    expect(w.instance.state).toBe(S.PREPARING);
    expect(attemptOf(w).metadata.trouble).toMatch(/ETIMEDOUT/);
    attemptOf(w).metadata.troubleSince = new Date(0).toISOString();
    await w.executor.advance(INSTANCE);
    expect(w.instance).toMatchObject({ state: S.ASLEEP });
    expect(w.instance.lastError).toMatch(/stopped trying/);
  });

  it('is not held back by one that does not come up, and says so', async () => {
    const db = w.appOf('api-db');
    w.standing.set(db.id, 'starting');
    await visit();
    await w.executor.advance(INSTANCE);
    expect(w.appOf('api').replicas).toBe(0);
    // The time is its own: the others are given theirs once they start.
    w.standingSince.set(db.id, new Date(Date.now() - 6 * 60_000));
    attemptOf(w).createdAt = new Date(Date.now() - 6 * 60_000);
    expect(await w.drive()).toBe(S.READY);
    expect(copies(w)).toEqual(ALL);
    expect(w.appOf('api-db').status).toBe('degraded');
    expect(w.instance.lastError).toMatch(/"api-db" started again and did not/);
  });

  it('is removed while it wakes up', async () => {
    await visit();
    await w.executor.advance(INSTANCE);
    await w.service.remove(USER, project(w), INSTANCE);
    expect(await w.drive()).toBe(S.REMOVED);
  });
});

/** Every point at which a worker can die, one run each. */
describe('a worker that dies', () => {
  const survive = async (
    prepare: (w: ExecutorWorld) => Promise<void>,
    ends: S,
    check: (w: ExecutorWorld) => void,
  ) => {
    const whole = await readyWorld();
    await prepare(whole);
    whole.life.calls = 0;
    await whole.drive();
    const total = whole.life.calls;
    expect(total).toBeGreaterThan(10);
    for (let at = 1; at <= total; at++) {
      const w = await readyWorld();
      await prepare(w);
      Object.assign(w.life, { calls: 0, dieAt: at });
      await w.drive().catch(() => undefined);
      w.revive();
      for (let i = 0; i < 3; i++) {
        await w.rounds.run();
        await w.drive();
      }
      expect([at, w.instance.state]).toEqual([at, ends]);
      check(w);
    }
  };

  it('while it wakes leaves nothing half awake', async () => {
    await survive(
      async (w) => {
        await asleep(w);
        await w.sleep.wake(USER, project(w), INSTANCE);
      },
      S.READY,
      (w) => {
        expect(copies(w)).toEqual(ALL);
        expect(w.instance.asleep).toBeNull();
        expect(w.released).toEqual([]);
        expect(attemptOf(w).status).toBe(OperationStatus.COMPLETED);
      },
    );
  }, 30_000);

  it('while it falls asleep leaves nothing running', async () => {
    await survive(
      (w) => w.sleep.sleep(USER, project(w), INSTANCE),
      S.ASLEEP,
      (w) => {
        expect(Object.values(copies(w))).toEqual([0, 0, 0, 0]);
        expect(w.instance.asleep.down).toBe(true);
        expect(w.instance.asleep.copies).toEqual(
          Object.fromEntries(
            w.own().map((a) => [a.id, ALL[a.componentName as 'api']]),
          ),
        );
      },
    );
  }, 30_000);
});
