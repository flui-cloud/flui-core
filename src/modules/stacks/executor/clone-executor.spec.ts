jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { fluiImageName } from '../../flui-registry/registry-image';
import { ALICE, CloneWorld, cloneWorld } from '../testing/clone-world';
import type { CopyWork } from './copy-components.service';

const MINUTE = 60_000;
const RAW = 'connect ETIMEDOUT 10.0.0.4:6443';

const cloningOf = (w: CloneWorld) => w.cloneRow().cloning;
const attemptsOf = (w: CloneWorld) => w.cloneOps().map((o) => o.status);

async function until(w: CloneWorld, name: string): Promise<string> {
  const { stackId } = await w.clone();
  for (let i = 0; i < 6 && !w.released.includes(name); i++) {
    await w.executor.advance(stackId);
    if (!w.released.includes(name)) w.settleReleases();
  }
  return stackId;
}

/** Images of its own in the registry of Flui, for two components. */
function withOwnImages(w: CloneWorld) {
  const host = 'registry.flui.example';
  for (const app of w.tables.apps.filter((a) =>
    ['api', 'postgres'].includes(a.componentName),
  )) {
    const imageRef = `${fluiImageName(host, app.id)}:4f1c2e9`;
    Object.assign(app, { imageRef, imageRegistryHost: host });
    for (const r of w.tables.revisions) {
      if (r.applicationId === app.id) {
        Object.assign(r, { imageRef, imageDigest: `sha256:${'a'.repeat(64)}` });
      }
    }
  }
}

describe('a component with data that starts and is never ready', () => {
  it('is asked about once its time is over, and goes on once a person vouches for the data', async () => {
    const w = cloneWorld();
    const stackId = await until(w, 'postgres');
    w.settleReleases();
    const postgres = w.appOf('postgres');
    postgres.status = 'degraded' as never;
    w.pods.set(
      postgres.id,
      w.podOf(postgres, { restartCount: 0, state: { running: {} } }),
    );
    await w.executor.advance(stackId);
    expect(cloningOf(w).state).toBe('making');
    w.cloneOps()[0].metadata.troubleSince = new Date(
      Date.now() - 21 * MINUTE,
    ).toISOString();
    expect(await w.executor.advance(stackId)).toBeNull();
    expect(cloningOf(w).state).toBe('needs_check');
    expect(w.appOf('postgres').status).toBe('stopped');
    await w.service.retry(ALICE, w.projectId, stackId, true);
    w.pods.clear();
    await w.drive();
    expect(cloningOf(w)).toBeNull();
  });

  it('takes the word of a person whatever it stopped for', async () => {
    const w = cloneWorld();
    const stackId = await until(w, 'postgres');
    w.failRelease('postgres');
    cloningOf(w).state = 'failed';
    await w.service.retry(ALICE, w.projectId, stackId, true);
    expect(cloningOf(w).dataCheckedAt).toBeTruthy();
    await w.drive();
    expect(cloningOf(w)).toBeNull();
  });
});

describe('a copy somebody else has now', () => {
  it('brings no further image', async () => {
    const w = cloneWorld();
    withOwnImages(w);
    const { stackId } = await w.clone();
    w.copier.copy = async (copy) => {
      w.images.push(copy);
      await w.clones.giveUp(stackId);
    };
    await w.executor.advance(stackId);
    expect(w.images).toHaveLength(1);
    expect(w.released).toEqual([]);
    expect(w.cloneOps()[0].metadata.trouble ?? null).toBeNull();
  });

  it('cuts short what takes long', async () => {
    const w = cloneWorld();
    const { stackId } = await w.clone();
    jest.useFakeTimers();
    try {
      const { components } = w.executor as unknown as {
        components: { advance: (work: CopyWork) => Promise<never> };
      };
      const stopped: boolean[] = [];
      components.advance = async ({ stop, assertCurrent }) => {
        await jest.advanceTimersByTimeAsync(31_000);
        stopped.push(stop.aborted);
        await w.clones.giveUp(stackId);
        await jest.advanceTimersByTimeAsync(31_000);
        stopped.push(stop.aborted);
        await assertCurrent();
        throw new Error('it should not get here');
      };
      await w.executor.advance(stackId);
      expect(stopped).toEqual([false, true]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('is not said to be in trouble by whoever had it before', async () => {
    const w = cloneWorld();
    const { stackId } = await w.clone();
    const { components } = w.executor as unknown as {
      components: { advance: () => Promise<never> };
    };
    components.advance = async () => {
      await w.clones.giveUp(stackId);
      throw new Error('This operation was aborted');
    };
    expect(await w.executor.advance(stackId)).not.toBeNull();
    expect(w.cloneOps()[0].metadata.trouble ?? null).toBeNull();
    expect(cloningOf(w)).toMatchObject({ state: 'leaving', error: null });
  });
});

describe('the operation of a copy whose worker ends before it is closed', () => {
  const dieClosing = async (w: CloneWorld, stackId: string) => {
    const { attempts } = w.executor as unknown as {
      attempts: { close: () => Promise<void> };
    };
    const { close } = attempts;
    attempts.close = async () => {
      throw new Error('killed');
    };
    await w.executor.advance(stackId).catch(() => undefined);
    attempts.close = close;
  };

  it('is closed by the next round once the copy runs', async () => {
    const w = cloneWorld();
    const { stackId } = await w.clone();
    for (let i = 0; i < 40; i++) {
      if (w.own().every((a) => a.status === 'running')) break;
      await w.executor.advance(stackId);
      w.settleReleases();
    }
    await dieClosing(w, stackId);
    expect(cloningOf(w)).toBeNull();
    expect(attemptsOf(w)).toEqual(['IN_PROGRESS']);
    await w.queue.round();
    expect(attemptsOf(w)).toEqual(['COMPLETED']);
  });

  it('keeps why the copy stopped', async () => {
    const w = cloneWorld();
    const stackId = await until(w, 'postgres');
    w.failRelease('postgres');
    await dieClosing(w, stackId);
    expect(cloningOf(w).state).toBe('needs_check');
    await w.queue.round();
    expect(w.cloneOps()).toMatchObject([
      { status: 'FAILED', errorMessage: cloningOf(w).error },
    ]);
  });

  it('is left alone while the copy is being made, and cancelled with one given up', async () => {
    const w = cloneWorld();
    const { stackId } = await w.clone();
    await w.queue.round();
    expect(attemptsOf(w)).toEqual(['IN_PROGRESS']);
    await w.clones.giveUp(stackId);
    await w.queue.round();
    expect(attemptsOf(w)).toEqual(['CANCELLED']);
  });

  it('is not said to have worked when a later one did', async () => {
    const w = cloneWorld();
    const stackId = await until(w, 'postgres');
    w.failRelease('postgres');
    await dieClosing(w, stackId);
    await w.service.retry(ALICE, w.projectId, stackId, true);
    await w.drive();
    await w.queue.round();
    expect(attemptsOf(w)).toEqual(['FAILED', 'COMPLETED']);
  });
});

describe('what people are told of a copy', () => {
  it('is never the text of a program', async () => {
    const w = cloneWorld();
    withOwnImages(w);
    const { stackId } = await w.clone();
    w.copier.copy = async () => {
      throw new Error(RAW);
    };
    await w.executor.advance(stackId);
    const [attempt] = w.cloneOps();
    expect(attempt.metadata.trouble).toMatch(/did not answer as expected/);
    attempt.metadata.troubleSince = new Date(
      Date.now() - 21 * MINUTE,
    ).toISOString();
    await w.executor.advance(stackId);
    expect(cloningOf(w)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('stopped trying'),
    });
    expect(JSON.stringify([cloningOf(w), w.cloneOps()])).not.toContain(RAW);
  });

  it('is not what the cluster answered to a removal either', async () => {
    const w = cloneWorld();
    const { stackId } = await w.clone();
    await w.service.abandon(ALICE, w.projectId, stackId);
    w.deploys.fails = RAW;
    await w.executor.advance(stackId);
    expect(cloningOf(w).error).toMatch(/^"\S+": /);
    expect(cloningOf(w).error).not.toContain(RAW);
    w.deploys.deleteApplication = async () => {
      throw new Error(RAW);
    };
    await w.executor.advance(stackId);
    expect(cloningOf(w).error).toMatch(/did not answer as expected/);
    expect(cloningOf(w).error).not.toContain(RAW);
  });
});
