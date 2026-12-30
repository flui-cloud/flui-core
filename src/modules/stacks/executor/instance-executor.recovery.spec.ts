jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { NotFoundException } from '@nestjs/common';
import { NEVER_QUEUED_MESSAGE } from '../../applications/services/application-deploy.service';
import {
  OperationStatus,
  OperationStep,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../testing/executor-world';
import type { CopyWork } from './copy-components.service';

const USER = { userId: REQUESTER } as never;
const later = () => new Promise((resolve) => setTimeout(resolve, 20));

let w: ExecutorWorld;
const fixed = () => ({
  component: 'api',
  from: 'artifact' as const,
  ref: w.digest('d'),
});
const releasesOf = (name: string) =>
  w.released.filter((n) => n === name).length;
const update = (more?: { dataChecked?: boolean }) =>
  w.service.update(USER, w.instance.projectId, INSTANCE, [fixed()], more);
const outOfTime = () => {
  const [attempt] = w.attemptsOf().slice(-1);
  attempt.metadata = {
    ...attempt.metadata,
    troubleSince: new Date(0).toISOString(),
  };
};
/** What the cluster says of the container of `api`. */
const apiIs = (status: object | null) => {
  const app = w.appOf('api');
  w.pods.set(
    app.id,
    status
      ? [
          {
            spec: { containers: [{ name: 'main', image: app.imageRef }] },
            status: { containerStatuses: [{ name: 'main', ...status }] },
          },
        ]
      : [],
  );
};
const CRASHES = {
  restartCount: 4,
  state: { waiting: { reason: 'CrashLoopBackOff' } },
  lastState: { terminated: { exitCode: 1 } },
};
const STARTING = { restartCount: 0, state: { running: {} } };

beforeEach(async () => {
  w = await executorWorld();
  while (!w.released.includes('api')) {
    await w.executor.advance(INSTANCE);
    if (!w.released.includes('api')) w.settleReleases();
  }
});

describe('a release that ended before its container started', () => {
  beforeEach(async () => {
    w.settleReleases();
    w.appOf('api').status = 'waiting_for_room' as never;
    await w.executor.advance(INSTANCE);
    w.appOf('api').status = 'degraded' as never;
  });

  it('stops at once when the container that came later fails on its data', async () => {
    apiIs(CRASHES);
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.NEEDS_CHECK);
    expect(w.appOf('api')).toMatchObject({ status: 'stopped', replicas: 0 });
    await expect(update()).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_DATA_UNCERTAIN' },
    });
    await later();
    await update({ dataChecked: true });
    expect(await w.drive()).toBe(S.READY);
    expect(releasesOf('api')).toBe(2);
    expect(w.appOf('api').replicas).toBe(2);
  });

  it('starts the same version again once a person says the data is good', async () => {
    apiIs(CRASHES);
    await w.executor.advance(INSTANCE);
    await later();
    const { projectId } = w.instance;
    await w.service.retry(USER, projectId, INSTANCE, { dataChecked: true });
    expect(await w.drive()).toBe(S.READY);
    expect(releasesOf('api')).toBe(2);
  });

  it('never meets another version while it may still be changing the data', async () => {
    for (const seen of [STARTING, null]) {
      apiIs(seen);
      await update();
      expect((await w.executor.advance(INSTANCE)).state).toBe(S.PREPARING);
      expect(releasesOf('api')).toBe(1);
    }
    apiIs(CRASHES);
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.NEEDS_CHECK);
    expect(releasesOf('api')).toBe(1);
  });

  it('is uncertain, not failed, when it never comes up in the time there is', async () => {
    apiIs(STARTING);
    await w.executor.advance(INSTANCE);
    outOfTime();
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.NEEDS_CHECK);
    expect(w.appOf('api').replicas).toBe(0);
  });

  it('gives way to another version when its container never started', async () => {
    apiIs({ restartCount: 0, state: { waiting: {} } });
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.PREPARING);
    await update();
    expect(await w.drive()).toBe(S.READY);
    expect(releasesOf('api')).toBe(2);
  });
});

it('looks again at a container that had not started when its release failed', async () => {
  apiIs({ restartCount: 0, state: { waiting: {} } });
  w.failRelease('api');
  expect((await w.executor.advance(INSTANCE)).state).toBe(S.FAILED);
  // It was left there, and starts when its image arrives.
  apiIs(CRASHES);
  await update();
  expect((await w.executor.advance(INSTANCE)).state).toBe(S.NEEDS_CHECK);
  expect(releasesOf('api')).toBe(1);
});

describe('a release that failed before anything of it was there', () => {
  const failEarly = () => {
    w.management.stop = async () => {
      throw new NotFoundException('Deployment "x" not found in namespace "n".');
    };
    w.failRelease('api', 'timed out', OperationStep.APP_DEPLOY_APPLY_MANIFESTS);
  };

  it('asks about the data, with nothing to stop, and goes on once it is answered', async () => {
    failEarly();
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.NEEDS_CHECK);
    await later();
    const { projectId } = w.instance;
    await w.service.retry(USER, projectId, INSTANCE, { dataChecked: true });
    expect(await w.drive()).toBe(S.READY);
  });

  it('takes the word of a person about the data whatever it stopped for', async () => {
    failEarly();
    w.instance.state = S.FAILED;
    await later();
    await update({ dataChecked: true });
    expect(w.instance.dataCheckedAt).toBeInstanceOf(Date);
    expect(await w.drive()).toBe(S.READY);
  });
});

it('releases again what the queue refused, and gives up only when it lasts', async () => {
  const refuse = () => {
    const op = w.ops.rows.at(-1);
    const app = w.appOf('api');
    Object.assign(op, {
      status: OperationStatus.FAILED,
      errorMessage: NEVER_QUEUED_MESSAGE,
      completedAt: new Date(),
    });
    app.desiredImageGeneration -= 1;
    app.status = 'pending' as never;
  };
  refuse();
  expect((await w.executor.advance(INSTANCE)).state).toBe(S.PREPARING);
  expect(releasesOf('api')).toBe(2);
  expect(await w.drive()).toBe(S.READY);
});

it('does not count the silence of a worker from before what is asked now', async () => {
  await w.drive();
  Object.assign(w.instance, {
    lockToken: 'dead',
    lockExpiresAt: new Date(Date.now() - 3 * 3_600_000),
  });
  await update();
  expect(w.instance.lockExpiresAt).toBeNull();
  expect(await w.drive()).toBe(S.READY);
});

it('leaves the lock of a worker that is there to it', async () => {
  const until = new Date(Date.now() + 60_000);
  Object.assign(w.instance, { lockToken: 'alive', lockExpiresAt: until });
  await update();
  expect(w.instance.lockExpiresAt).toBe(until);
});

describe('how an attempt ends when its worker dies right before writing it', () => {
  /** Everything up to the end works, and the end is not written. */
  const dieClosing = async () => {
    const { move } = w.instances;
    w.instances.move = async (held, to, facts) => {
      const moved = await move.call(w.instances, held, to, facts);
      if (to !== S.PREPARING) w.life.dead = true;
      return moved;
    };
    for (let i = 0; i < 10 && !w.life.dead; i++) {
      await w.executor.advance(INSTANCE).catch(() => undefined);
      if (!w.life.dead) w.settleReleases();
    }
    w.instances.move = move;
    w.revive();
  };

  it('is ready first, and the next look closes it', async () => {
    await dieClosing();
    expect(w.instance.state).toBe(S.READY);
    expect(w.attemptsOf()).toMatchObject([{ status: 'IN_PROGRESS' }]);
    w.appOf('api').status = 'degraded' as never;
    await w.rounds.run();
    expect(w.attemptsOf()).toMatchObject([
      { status: 'COMPLETED', progress: 100 },
    ]);
    expect(w.instance.state).toBe(S.READY);
  });

  it('keeps why it stopped', async () => {
    apiIs(CRASHES);
    w.failRelease('api');
    await dieClosing();
    expect(w.instance.state).toBe(S.NEEDS_CHECK);
    await w.executor.advance(INSTANCE);
    expect(w.attemptsOf()).toMatchObject([
      { status: 'FAILED', errorMessage: w.instance.lastError },
    ]);
  });
});

describe('what people are told', () => {
  const RAW = [
    'connect ETIMEDOUT 10.0.0.4:6443',
    'duplicate key value violates unique constraint "UQ_applications_slug"',
    'HTTP-Code: 500 Message: etcdserver: request timed out',
  ];

  it.each(RAW)('is never the text of a program: %s', async (raw) => {
    w.settleReleases();
    w.disk.hold = async () => {
      throw new Error(raw);
    };
    await w.executor.advance(INSTANCE);
    const [attempt] = w.attemptsOf();
    expect(attempt.metadata.trouble).toMatch(/did not answer/);
    outOfTime();
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.FAILED);
    const told = JSON.stringify([w.instance.lastError, w.attemptsOf()]);
    expect(told).not.toContain(raw.slice(0, 20));
    expect(w.instance.lastError).toContain('stopped trying');
  });

  it('names the component whose release failed, without the words of the cluster', async () => {
    apiIs({ restartCount: 0, state: { waiting: {} } });
    w.failRelease(
      'api',
      'Timeout waiting for Deployment/api-c0d3x1 to be ready after 60000ms',
    );
    await w.executor.advance(INSTANCE);
    expect(w.instance.lastError).toBe(
      '"api": It was not ready in time. Its log may say why. No value was given for WEBHOOK_TOKEN.',
    );
  });
});

it('tells what takes long to stop as soon as something else is wanted', async () => {
  jest.useFakeTimers();
  try {
    const { components } = w.executor as unknown as {
      components: { advance: (work: CopyWork) => Promise<never> };
    };
    let stopped: boolean[] = [];
    components.advance = async ({ stop, assertCurrent }) => {
      await jest.advanceTimersByTimeAsync(31_000);
      stopped = [stop.aborted];
      await w.instances.requestRemoval(INSTANCE);
      await jest.advanceTimersByTimeAsync(31_000);
      stopped.push(stop.aborted);
      await assertCurrent();
      throw new Error('it should not get here');
    };
    expect((await w.executor.advance(INSTANCE)).againInMs).toBe(0);
    expect(stopped).toEqual([false, true]);
    expect(w.attemptsOf()[0].metadata.trouble ?? null).toBeNull();
  } finally {
    jest.useRealTimers();
  }
});
