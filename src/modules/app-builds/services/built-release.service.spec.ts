jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ReleaseOvertakenError } from '../../applications/services/application-deploy.service';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { originalStopped } from '../../stacks/stack-errors';
import {
  BuiltReleaseService,
  HeldBuild,
  RELEASE_HELD_BUILD,
} from './built-release.service';

const HELD_FOR = 10 * 60_000;

function world() {
  const app = {
    id: 'a1',
    name: 'web',
    userId: 'u1',
    imageRef: 'web:1',
    desiredImageGeneration: 4,
  };
  const state = { app: app as typeof app | null, error: null as Error | null };
  const jobs = new Map<string, any>();
  const released: string[] = [];
  const deploy = jest.fn(
    async (
      _id: string,
      imageRef: string,
      _user: string,
      { expectedGeneration }: { expectedGeneration?: number },
    ) => {
      if (state.error) throw state.error;
      if (
        (expectedGeneration ?? app.desiredImageGeneration) !==
        app.desiredImageGeneration
      ) {
        throw new ReleaseOvertakenError();
      }
      app.desiredImageGeneration += 1;
      released.push(imageRef);
      return { id: 'op' };
    },
  );
  const queue = {
    getJobs: async () => [...jobs.values()],
    add: async (name: string, data: HeldBuild, options: any) => {
      // As the queue does: one that is there already stays as it was.
      if (jobs.has(options.jobId)) return;
      jobs.set(options.jobId, { name, data, options });
    },
  };
  const said: string[] = [];
  const operations: any[] = [];
  const service = new BuiltReleaseService(
    { triggerDeployWithImage: deploy } as never,
    { findOne: async () => state.app } as never,
    {
      create: (row: object) => row,
      save: async (row: object) => void operations.push(row),
    } as never,
    {
      createAuditEvent: async ({ changeMetadata }: any) =>
        void said.push(changeMetadata.reason),
    } as never,
    queue as never,
  );
  /** As the processor does: the application names the new image before its release is asked for. */
  const built = async (imageRef: string, buildId: string) => {
    app.imageRef = imageRef;
    const release = await service.release(app as never, imageRef, buildId);
    jest.setSystemTime(Date.now() + 1000);
    return release;
  };
  const hold = () => {
    state.error = originalStopped(
      new Date(Date.now() + HELD_FOR).toISOString(),
    );
  };
  const held = () => [...jobs.values()].map((job) => job.data as HeldBuild);
  return {
    service,
    app,
    state,
    jobs,
    deploy,
    released,
    said,
    operations,
    built,
    hold,
    held,
  };
}

describe('the release of what Flui built itself', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse('2026-12-27T10:00:00Z') });
  });
  afterEach(() => jest.useRealTimers());

  it('goes on as before when nothing is in the way', async () => {
    const { built, jobs, deploy, said } = world();
    expect(await built('web:2', 'b1')).toEqual({ id: 'op' });
    expect(deploy).toHaveBeenCalledWith('a1', 'web:2', 'u1', { origin: 'ci' });
    expect(jobs.size).toBe(0);
    expect(said).toEqual([]);
  });

  it('comes after the stop of the original, and the history says from when', async () => {
    const { service, state, jobs, built, hold, held, released, said } = world();
    hold();
    expect(await built('web:2', 'b1')).toBeNull();
    const [{ name, options }] = [...jobs.values()];
    expect(name).toBe(RELEASE_HELD_BUILD);
    expect(options.delay).toBeGreaterThan(HELD_FOR);
    expect(options.delay).toBeLessThan(HELD_FOR + 2 * 60_000);
    expect(said).toEqual([
      expect.stringMatching(/its release waits.* from 10:11 UTC on 27 Dec/),
    ]);
    // Stopped once more: it is refused again, and the queue comes back.
    await expect(service.releaseHeld(held()[0], false)).rejects.toThrow(
      /stopped/,
    );
    expect(options.attempts).toBeGreaterThan(1);
    state.error = null;
    await service.releaseHeld(held()[0], false);
    expect(released).toEqual(['web:2']);
  });

  it('is of the last one built, also while the one before runs in the queue', async () => {
    const { service, state, built, hold, held, released } = world();
    hold();
    await built('web:2', 'b1');
    await built('web:3', 'b2');
    expect(held().map((one) => one.imageRef)).toEqual(['web:2', 'web:3']);
    state.error = null;
    await service.releaseHeld(held()[0], false);
    await service.releaseHeld(held()[1], false);
    expect(released).toEqual(['web:3']);
  });

  it('gives way to a rollback asked for since, and says so', async () => {
    const { service, app, state, built, hold, held, released, said } = world();
    hold();
    await built('web:2', 'b1');
    state.error = null;
    app.desiredImageGeneration += 1;
    await service.releaseHeld(held()[0], false);
    expect(released).toEqual([]);
    expect(said.at(-1)).toMatch(
      /released since, so the build that waited is not/,
    );
  });

  it('gives way to a removal', async () => {
    const { service, state, deploy, built, hold, held } = world();
    hold();
    await built('web:2', 'b1');
    deploy.mockClear();
    state.app = null;
    await service.releaseHeld(held()[0], true);
    expect(deploy).not.toHaveBeenCalled();
  });

  it('leaves a failed release behind when the last try fails, and not before', async () => {
    const { service, state, built, hold, held, said, operations } = world();
    hold();
    await built('web:2', 'b1');
    state.error = new Error('the image is not allowed');
    const [one] = held();
    await expect(service.releaseHeld(one, false)).rejects.toThrow('allowed');
    expect(operations).toEqual([]);
    await expect(service.releaseHeld(one, true)).rejects.toThrow('allowed');
    expect(operations).toEqual([
      expect.objectContaining({
        status: OperationStatus.FAILED,
        resourceId: 'a1',
        errorMessage: expect.stringMatching(
          /goes on with the version it ran before: the image is not allowed\. Deploy/,
        ),
        metadata: expect.objectContaining({ imageRef: 'web:2', buildId: 'b1' }),
      }),
    ]);
    expect(said.at(-1)).toMatch(/was not released/);
  });

  it('fails as before for any other reason', async () => {
    const { state, jobs, built } = world();
    state.error = new Error('denied');
    await expect(built('web:2', 'b1')).rejects.toThrow('denied');
    expect(jobs.size).toBe(0);
  });
});
