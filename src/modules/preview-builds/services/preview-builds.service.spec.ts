jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));
jest.mock('@kubernetes/client-node', () => ({}));

import { UnauthorizedException } from '@nestjs/common';
import { AppBuildStatus } from '../../app-builds/enums/app-build-status.enum';
import { GithubUnansweredError } from '../../applications/utils/reported-runs';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import {
  PreviewRun,
  PullRequestFacts,
  PreviewBuildStatus as S,
} from '../core/preview-build.core';
import {
  PreviewReport,
  previewReportToken,
} from '../core/preview-workflow.core';
import { PreviewBuildEntity } from '../entities/preview-build.entity';
import { repositoryChanged } from '../preview-errors';
import { ImageLook } from './preview-images.service';
import { forkRefused } from '../preview-errors';
import { PreviewBuildsService } from './preview-builds.service';

const APP = '3f6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b31';
const OTHER_APP = '4a6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b32';
const STACK = '11111111-1111-4111-8111-111111111111';
const HEAD = 'a'.repeat(40);
const NEXT = 'c'.repeat(40);
const DIGEST = `sha256:${'b'.repeat(64)}`;
const FALSE_DIGEST = `sha256:${'f'.repeat(64)}`;
const IMAGE =
  'ghcr.io/acme/shop-flui-previews-3f6d1a2b8c4e4f7a9b1d2e5c7a9f0b31';
const FILE = '.github/workflows/preview-flui-shop.yml';
const KEY = 'flui_pv_key';
const OPENED = new Date('2026-01-01T00:00:00Z');

function harness({ automatic = false }: { automatic?: boolean } = {}) {
  const builds = new MemoryRepository<PreviewBuildEntity>();
  Object.assign(builds, {
    createQueryBuilder: () => ({
      insert: () => ({
        values: (row: Partial<PreviewBuildEntity>) => ({
          orIgnore: () => ({
            execute: async () => {
              const live = [S.REQUESTED, S.BUILDING, S.READY];
              const taken = builds.rows.some(
                (b) =>
                  b.applicationId === row.applicationId &&
                  b.commitSha === row.commitSha &&
                  live.includes(b.status),
              );
              if (!taken)
                await builds.save(builds.create({ attempts: 0, ...row }));
            },
          }),
        }),
      }),
    }),
  });
  // What was read stays as it was, as with a database.
  const findOne = builds.findOne;
  builds.findOne = async (query) => {
    const row = await findOne(query);
    return row && { ...row };
  };

  const releases = new MemoryRepository<Record<string, unknown>>();
  const written = jest.spyOn(releases, 'save');
  const updated = jest.spyOn(releases, 'update');

  const pulls = new Map<number, PullRequestFacts>([
    [
      7,
      {
        number: 7,
        open: true,
        headSha: HEAD,
        headBranch: 'feature/x',
        fork: false,
        headRepositoryId: '42',
        openedAt: OPENED,
      },
    ],
    [
      8,
      {
        number: 8,
        open: true,
        headSha: NEXT,
        headBranch: 'feature/y',
        fork: false,
        headRepositoryId: '42',
        openedAt: OPENED,
      },
    ],
    [
      9,
      {
        number: 9,
        open: true,
        headSha: 'd'.repeat(40),
        headBranch: 'main',
        fork: true,
        headRepositoryId: '43',
        openedAt: OPENED,
      },
    ],
  ]);
  const runs: PreviewRun[] = [];
  const github = {
    pullRequest: jest.fn(async (_: unknown, n: number) => pulls.get(n) ?? null),
    branchHead: jest.fn(async (_: unknown, b: string) =>
      b === 'feature/x' ? HEAD : null,
    ),
    ownCommit: jest.fn(
      async (_: unknown, ref: string, _branch: string) =>
        [HEAD, NEXT].find((sha) => sha.startsWith(ref)) ?? null,
    ),
    start: jest.fn(async (..._args: unknown[]) => true),
    run: jest.fn(
      async (_: unknown, id: string) => runs.find((r) => r.id === id) ?? null,
    ),
    runsFor: jest.fn(
      async (_: unknown, __: string, b: Record<string, string>) =>
        runs.filter((r) =>
          b.id
            ? r.event === 'workflow_dispatch' &&
              r.title === `Flui preview ${b.id}`
            : r.event === 'pull_request' && r.headSha === b.commitSha,
        ),
    ),
  };
  const images = {
    look: jest.fn(
      async (..._args: unknown[]): Promise<ImageLook> => ({
        state: 'there',
        digest: DIGEST,
      }),
    ),
    cleanUp: jest.fn(async (..._args: unknown[]) => 0),
  };
  const subject = {
    app: { id: APP, name: 'Shop', slug: 'shop', stackId: STACK },
    repository: { userId: 'u', repositoryFullName: 'acme/shop' },
    workflow: { branch: 'main', imageName: IMAGE, automatic },
  };
  const workflows = {
    subject: jest.fn(async () => subject),
    keyOf: jest.fn(async (id: string) =>
      id === APP ? { key: KEY, stackId: STACK } : null,
    ),
    accountOf: jest.fn(async () => 'u'),
  };
  const service = new PreviewBuildsService(
    builds as never,
    releases as never,
    workflows as never,
    github as never,
    images as never,
    {
      assertAllowed: async (_: unknown, number: number) => {
        throw forkRefused(number);
      },
    } as never,
  );
  const run = (over: Partial<PreviewRun> = {}): PreviewRun => {
    const one: PreviewRun = {
      id: String(100 + runs.length),
      url: 'https://github.test/run',
      path: FILE,
      event: 'workflow_dispatch',
      title: `Flui preview ${builds.rows.at(-1)?.id}`,
      headBranch: 'main',
      headSha: 'e'.repeat(40),
      fork: false,
      headRepositoryId: '42',
      pullRequests: [],
      startedAt: new Date(),
      completed: true,
      conclusion: 'success',
      ...over,
    };
    runs.push(one);
    return one;
  };
  const ofPullRequest = (over: Partial<PreviewRun> = {}) =>
    run({
      event: 'pull_request',
      title: 'a title anybody can write',
      headBranch: 'feature/x',
      headSha: HEAD,
      pullRequests: [7],
      ...over,
    });
  const age = (minutes: number) => {
    const by = minutes * 60_000;
    for (const row of builds.rows) {
      row.createdAt = new Date(row.createdAt.getTime() - by);
      if (row.askedAt) row.askedAt = new Date(row.askedAt.getTime() - by);
    }
  };
  return {
    service,
    builds,
    releases,
    written,
    updated,
    pulls,
    runs,
    github,
    images,
    workflows,
    subject,
    run,
    ofPullRequest,
    age,
  };
}

const fromPull = (ref: string) =>
  ({ applicationId: APP, from: 'pull_request', ref }) as const;

const reportOf = (over: Partial<PreviewReport> = {}): PreviewReport => ({
  appId: APP,
  event: 'pull_request',
  pullRequest: '7',
  commitSha: HEAD,
  runId: '100',
  status: 'success',
  imageDigest: DIGEST,
  ...over,
});

const release = {
  applicationId: APP,
  commitSha: HEAD,
  status: AppBuildStatus.COMPLETED,
  imageRef: `ghcr.io/acme/shop:${HEAD.slice(0, 7)}`,
  imageDigest: DIGEST,
  externalUrl: 'https://github.test/release',
};

describe('looking for a build that is there already', () => {
  it('starts nothing, and gives one only once it is ready', async () => {
    const w = harness();
    expect(await w.service.built(fromPull('7'))).toBeNull();
    expect([w.builds.rows, w.github.start.mock.calls]).toEqual([[], []]);
    const { id } = await w.service.request(fromPull('7'));
    expect(await w.service.built(fromPull('7'))).toBeNull();
    w.run();
    await w.service.check(id);
    expect(await w.service.built(fromPull('7'))).toMatchObject({
      id,
      commitSha: HEAD,
      image: { digest: DIGEST },
    });
    w.pulls.get(7).headSha = NEXT;
    expect(await w.service.built(fromPull('7'))).toBeNull();
    await expect(w.service.built(fromPull('9'))).rejects.toMatchObject({
      status: 409,
    });
  });
});

describe('asking for a preview build', () => {
  it.each([
    ['a pull request', { from: 'pull_request', ref: '7' }, 7],
    ['a pull request written with #', { from: 'pull_request', ref: '#7' }, 7],
    ['a branch', { from: 'branch', ref: 'feature/x' }, null],
    ['a commit', { from: 'commit', ref: HEAD.slice(0, 9) }, null],
  ] as const)(
    'of %s builds the commit it ends with',
    async (_, asked, pullRequest) => {
      const { service, github, builds } = harness();
      const build = await service.request({ applicationId: APP, ...asked });

      expect(build).toMatchObject({
        commitSha: HEAD,
        pullRequest,
        status: S.REQUESTED,
        image: null,
      });
      expect(github.start).toHaveBeenCalledTimes(1);
      expect(github.start.mock.calls[0].slice(1)).toEqual([
        { file: 'preview-flui-shop.yml', branch: 'main' },
        expect.objectContaining({ id: builds.rows[0].id, commitSha: HEAD }),
      ]);
    },
  );

  it.each([
    ['branch', '--upload-pack=x'],
    ['branch', 'gone'],
    ['commit', 'HEAD'],
    ['commit', 'b'.repeat(40)],
    ['pull_request', '99'],
    ['pull_request', '7; rm -rf /'],
  ] as const)('refuses the %s "%s"', async (from, ref) => {
    const { service, github, builds } = harness();
    await expect(
      service.request({ applicationId: APP, from, ref }),
    ).rejects.toMatchObject({ response: { code: 'PREVIEW_VERSION_UNKNOWN' } });
    expect(github.start).not.toHaveBeenCalled();
    expect(builds.rows).toEqual([]);
  });

  it('never builds a pull request of another repository', async () => {
    const { service, github, builds } = harness({ automatic: true });
    for (const mayBeFork of [undefined, true] as const) {
      await expect(
        service.request({ ...fromPull('9'), mayBeFork }),
      ).rejects.toMatchObject({ response: { code: 'PREVIEW_FORK_REFUSED' } });
    }
    expect(github.start).not.toHaveBeenCalled();
    expect(builds.rows).toEqual([]);
  });

  it('starts one build when asked twice at once, and again for another pull request on the same commit', async () => {
    const { service, github, builds, pulls } = harness();
    const [a, b] = await Promise.all([
      service.request(fromPull('7')),
      service.request({ applicationId: APP, from: 'branch', ref: 'feature/x' }),
    ]);
    pulls.set(8, {
      number: 8,
      open: true,
      headSha: HEAD,
      headBranch: 'feature/x',
      fork: false,
      headRepositoryId: '42',
      openedAt: OPENED,
    });
    const c = await service.request(fromPull('8'));

    expect(new Set([a.id, b.id, c.id]).size).toBe(1);
    expect(github.start).toHaveBeenCalledTimes(1);
    expect(builds.rows).toHaveLength(1);
  });

  it('reuses the image a commit already has', async () => {
    const { service, github, run } = harness();
    const asked = await service.request(fromPull('7'));
    run();
    await service.check(asked.id);

    const again = await service.request({
      applicationId: APP,
      from: 'branch',
      ref: 'feature/x',
    });
    expect(again).toMatchObject({
      id: asked.id,
      status: S.READY,
      image: { ref: `${IMAGE}:${HEAD}@${DIGEST}`, digest: DIGEST },
    });
    expect(github.start).toHaveBeenCalledTimes(1);
  });

  it('builds again a commit whose image was cleaned up', async () => {
    const { service, github, run, images, builds } = harness();
    const asked = await service.request(fromPull('7'));
    run();
    await service.check(asked.id);
    images.look.mockResolvedValue({ state: 'gone' });

    const again = await service.request(fromPull('7'));
    expect(again.id).not.toBe(asked.id);
    expect(builds.rows.map((b) => b.status)).toEqual([S.EXPIRED, S.REQUESTED]);
    expect(github.start).toHaveBeenCalledTimes(2);
  });

  it('keeps an image the registry says nothing about', async () => {
    const { service, run, images } = harness();
    const asked = await service.request(fromPull('7'));
    run();
    await service.check(asked.id);
    images.look.mockResolvedValue({ state: 'unknown', reason: 'no answer' });
    expect(await service.request(fromPull('7'))).toMatchObject({
      id: asked.id,
      status: S.READY,
    });
  });

  it('uses the release of that very commit, by its digest, without touching it', async () => {
    const { service, github, releases, builds, written, updated } = harness();
    releases.rows.push({ ...release });
    expect(await service.request(fromPull('7'))).toMatchObject({
      id: null,
      pullRequest: 7,
      status: S.READY,
      image: {
        ref: `ghcr.io/acme/shop:${HEAD.slice(0, 7)}@${DIGEST}`,
        digest: DIGEST,
      },
    });
    expect(releases.rows).toEqual([release]);
    expect([...written.mock.calls, ...updated.mock.calls]).toEqual([]);
    expect(github.start).not.toHaveBeenCalled();
    expect(builds.rows).toEqual([]);
  });

  it.each([
    ['of another application', { applicationId: OTHER_APP }],
    ['of another commit', { commitSha: NEXT }],
    ['that failed', { status: AppBuildStatus.FAILED }],
    ['without a digest', { imageDigest: null }],
  ])('does not use a release %s', async (_, over) => {
    const { service, github, releases } = harness();
    releases.rows.push({ ...release, ...over });
    await service.request(fromPull('7'));
    expect(github.start).toHaveBeenCalledTimes(1);
  });

  it('waits for the build the pull request started by itself instead of starting another', async () => {
    const { service, github, ofPullRequest } = harness({ automatic: true });
    ofPullRequest({ completed: false, conclusion: null });
    expect(await service.request(fromPull('7'))).toMatchObject({
      status: S.BUILDING,
    });
    expect(github.start).not.toHaveBeenCalled();
  });

  it.each([
    ['failed', { conclusion: 'failure' }],
    ['is of another pull request', { pullRequests: [8] }],
    ['is of a fork', { fork: true }],
    ['is of another workflow', { path: '.github/workflows/flui-shop.yml' }],
  ])('starts one when the run it finds %s', async (_, over) => {
    const { service, github, ofPullRequest } = harness({ automatic: true });
    ofPullRequest(over);
    await service.request(fromPull('7'));
    expect(github.start).toHaveBeenCalledTimes(1);
  });

  it('starts one when the run is over and its image was cleaned up since, however often it is asked', async () => {
    const { service, github, images, run, runs, builds, ofPullRequest } =
      harness({ automatic: true });
    ofPullRequest();
    const first = await service.request(fromPull('7'));
    expect((await service.check(first.id)).status).toBe(S.READY);

    images.look.mockResolvedValue({ state: 'gone' });
    const again = await service.request(fromPull('7'));
    expect(again).toMatchObject({ status: S.REQUESTED });
    expect(github.start).toHaveBeenCalledTimes(1);
    run();
    images.look.mockResolvedValue({ state: 'there', digest: DIGEST });
    expect(await service.check(again.id)).toMatchObject({ status: S.READY });
    expect(builds.rows.map((b) => b.runId)).toEqual(runs.map((r) => r.id));
  });

  it('starts one when nobody can say whether the image of a finished run is there', async () => {
    const { service, github, images, ofPullRequest } = harness({
      automatic: true,
    });
    ofPullRequest();
    images.look.mockResolvedValue({ state: 'unknown', reason: 'no answer' });
    await service.request(fromPull('7'));
    expect(github.start).toHaveBeenCalledTimes(1);
  });

  it('looks once more whose the commit is, right before it starts', async () => {
    const { service, github, builds } = harness();
    github.ownCommit.mockResolvedValue(null);
    await expect(service.request(fromPull('7'))).rejects.toMatchObject({
      response: { code: 'PREVIEW_VERSION_UNKNOWN' },
    });
    expect(github.ownCommit).toHaveBeenCalledWith(
      expect.anything(),
      HEAD,
      'feature/x',
    );
    expect(github.start).not.toHaveBeenCalled();
    expect(builds.rows[0].status).toBe(S.FAILED);
  });

  it('looks again before every attempt, and stops for good when it is not', async () => {
    const { service, github, age } = harness();
    const { id } = await service.request({
      applicationId: APP,
      from: 'commit',
      ref: HEAD,
      branch: 'feature/x',
    });
    age(3);
    github.ownCommit.mockResolvedValue(null);
    expect(await service.check(id)).toMatchObject({
      status: S.FAILED,
      error: 'Commit aaaaaaa is no longer on a branch of acme/shop.',
    });
    expect(github.start).toHaveBeenCalledTimes(1);
  });

  it('gives an image out only as long as it is there, and notes when', async () => {
    const { service, builds, run } = harness();
    const { id } = await service.request(fromPull('7'));
    run();
    await service.check(id);
    for (const hand of [
      () => service.request(fromPull('7')),
      () => service.check(id),
      () => service.get(id),
    ]) {
      builds.rows[0].usedAt = new Date(0);
      expect((await hand()).image).not.toBeNull();
      expect(builds.rows[0].usedAt.getTime()).toBeGreaterThan(
        Date.now() - 5000,
      );
    }
  });

  it('builds again when the cleanup takes the image at that very moment', async () => {
    const { service, builds, run, images, github } = harness();
    const { id } = await service.request(fromPull('7'));
    run();
    await service.check(id);
    images.look.mockImplementationOnce(async () => {
      builds.rows[0].status = S.EXPIRED;
      return { state: 'there', digest: DIGEST };
    });
    const again = await service.request(fromPull('7'));
    expect(again).toMatchObject({ status: S.REQUESTED, image: null });
    expect(again.id).not.toBe(id);
    expect(github.start).toHaveBeenCalledTimes(2);
  });

  it('says so when the workflow is not on the default branch', async () => {
    const { service, github, builds } = harness();
    github.start.mockResolvedValue(false);
    await expect(service.request(fromPull('7'))).rejects.toMatchObject({
      response: { code: 'PREVIEW_WORKFLOW_MISSING' },
    });
    expect(builds.rows).toEqual([]);
    github.start.mockResolvedValue(true);
    expect((await service.request(fromPull('7'))).status).toBe(S.REQUESTED);
  });
});

describe('following a preview build', () => {
  it('goes from asked to built, and names the image by its content', async () => {
    const { service, run, runs, images } = harness();
    const { id } = await service.request(fromPull('7'));
    expect(await service.underway()).toEqual([id]);
    expect((await service.check(id)).status).toBe(S.REQUESTED);

    run({ completed: false, conclusion: null });
    expect(await service.check(id)).toMatchObject({
      status: S.BUILDING,
      image: null,
    });

    Object.assign(runs[0], { completed: true, conclusion: 'success' });
    expect(await service.check(id)).toMatchObject({
      status: S.READY,
      image: { ref: `${IMAGE}:${HEAD}@${DIGEST}`, digest: DIGEST },
      url: 'https://github.test/run',
      error: null,
    });
    expect(images.look).toHaveBeenLastCalledWith(
      { applicationId: APP, userId: 'u' },
      `${IMAGE}:${HEAD}`,
      'preview',
    );
    expect(images.cleanUp).toHaveBeenCalledTimes(1);
    expect(await service.underway()).toEqual([]);
  });

  it.each([
    [
      'ran from a branch, whose file anybody can change',
      { headBranch: 'feature/x' },
    ],
    ['carries the title of another', { title: 'Flui preview somebody-else' }],
    ['ran in a fork', { fork: true }],
    [
      'is of the workflow that releases',
      { path: '.github/workflows/flui-shop.yml' },
    ],
  ])('takes nothing from a run that %s', async (_, over) => {
    const { service, run, github, runs } = harness();
    const { id } = await service.request(fromPull('7'));
    run(over);
    github.runsFor.mockResolvedValue(runs);
    expect(await service.check(id)).toMatchObject({
      status: S.REQUESTED,
      image: null,
    });
  });

  it('says how it ended when it did not end well', async () => {
    const { service, run } = harness();
    const { id } = await service.request(fromPull('7'));
    run({ conclusion: 'failure' });
    expect(await service.check(id)).toMatchObject({
      status: S.FAILED,
      error: 'The build ended as "failure".',
    });
  });

  it('asks again when GitHub did not answer, three times at most', async () => {
    const { service, github, age } = harness();
    github.start.mockRejectedValue(new GithubUnansweredError('GitHub is away'));
    const { id } = await service.request(fromPull('7'));
    expect((await service.check(id)).status).toBe(S.REQUESTED);
    expect(github.start).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 2; i++) {
      age(3);
      await service.check(id);
    }
    expect(github.start).toHaveBeenCalledTimes(3);
    age(3);
    expect(await service.check(id)).toMatchObject({
      status: S.FAILED,
      error: 'GitHub did not start the build. GitHub is away',
    });
    expect(github.start).toHaveBeenCalledTimes(3);
  });

  it('asks once when two look at the same time', async () => {
    const { service, github, age } = harness();
    const { id } = await service.request(fromPull('7'));
    age(3);
    await Promise.all([service.check(id), service.check(id)]);
    expect(github.start).toHaveBeenCalledTimes(2);
  });

  it('changes nothing when GitHub does not answer, until it is too late', async () => {
    const { service, github, age } = harness();
    const { id } = await service.request(fromPull('7'));
    github.runsFor.mockRejectedValue(
      new GithubUnansweredError('GitHub is away'),
    );
    await expect(service.check(id)).rejects.toBeInstanceOf(
      GithubUnansweredError,
    );
    expect((await service.get(id)).status).toBe(S.REQUESTED);
    age(121);
    expect((await service.check(id)).status).toBe(S.FAILED);
  });

  it('ends when another repository has taken the place of its own', async () => {
    const { service, github } = harness();
    const { id } = await service.request(fromPull('7'));
    github.runsFor.mockRejectedValue(
      repositoryChanged('acme/shop', 'another repository has that name now.'),
    );
    expect(await service.check(id)).toMatchObject({
      status: S.FAILED,
      error: expect.stringContaining('another repository has that name now'),
    });
  });

  it('gives up on one that never ends', async () => {
    const { service, run, age } = harness();
    const { id } = await service.request(fromPull('7'));
    run({ completed: false, conclusion: null });
    age(121);
    expect(await service.check(id)).toMatchObject({
      status: S.FAILED,
      error: 'The build did not end in time.',
    });
  });

  it('fails when the build ended well and its image is not there', async () => {
    const { service, run, images } = harness();
    const { id } = await service.request(fromPull('7'));
    run();
    images.look.mockResolvedValue({ state: 'gone' });
    expect(await service.check(id)).toMatchObject({
      status: S.FAILED,
      image: null,
    });
  });

  it('waits when the registry does not answer and nobody said the digest', async () => {
    const { service, run, images } = harness();
    const { id } = await service.request(fromPull('7'));
    run();
    images.look.mockResolvedValue({ state: 'unknown', reason: 'no answer' });
    expect(await service.check(id)).toMatchObject({
      status: S.BUILDING,
      image: null,
    });
    images.look.mockResolvedValue({ state: 'there', digest: DIGEST });
    expect((await service.check(id)).status).toBe(S.READY);
  });
});

describe('whether a build still stands', () => {
  const build = { applicationId: APP, commitSha: HEAD, fork: false };
  it('does while its commit is the last one of the pull request', async () => {
    const { service, pulls } = harness();
    expect(await service.stands(build, 7)).toBe(true);
    pulls.set(7, {
      number: 7,
      open: true,
      headSha: NEXT,
      headBranch: 'feature/y',
      fork: false,
      headRepositoryId: '42',
      openedAt: OPENED,
    });
    expect(await service.stands(build, 7)).toBe(false);
  });

  it.each([
    ['closed', { open: false }],
    ['now of a fork', { fork: true }],
  ])('does not when it is %s', async (_, over) => {
    const { service, pulls } = harness();
    pulls.set(7, { ...pulls.get(7), ...over });
    expect(await service.stands(build, 7)).toBe(false);
  });

  it('does not when another repository has taken its place', async () => {
    const { service, github } = harness();
    github.pullRequest.mockRejectedValue(
      repositoryChanged('acme/shop', 'another repository has that name now.'),
    );
    expect(await service.stands(build, 7)).toBe(false);
  });

  it('does not when it is gone, and throws when GitHub does not answer', async () => {
    const { service, github } = harness();
    expect(await service.stands(build, 99)).toBe(false);
    github.pullRequest.mockRejectedValue(new GithubUnansweredError('away'));
    await expect(service.stands(build, 7)).rejects.toBeInstanceOf(
      GithubUnansweredError,
    );
  });
});

describe('what a preview build reports', () => {
  const send = (
    { service }: ReturnType<typeof harness>,
    report: PreviewReport,
    token = previewReportToken(KEY, STACK, report),
  ) => service.report(token, report);

  it('records a build the pull request started by itself', async () => {
    const h = harness({ automatic: true });
    h.ofPullRequest();
    await send(h, reportOf());
    expect(h.builds.rows).toEqual([
      expect.objectContaining({
        commitSha: HEAD,
        pullRequest: 7,
        event: 'pull_request',
        runId: '100',
        status: S.READY,
        imageDigest: DIGEST,
      }),
    ]);
  });

  it.each([
    ['another pull request', { pullRequest: '8' }],
    ['another commit', { commitSha: NEXT }],
    ['another image', { imageDigest: FALSE_DIGEST }],
    ['another run', { runId: '101' }],
    ['another event', { event: 'workflow_dispatch' }],
    ['another application', { appId: OTHER_APP }],
  ])('refuses a stolen token for %s', async (_, over) => {
    const h = harness({ automatic: true });
    h.ofPullRequest();
    const stolen = previewReportToken(KEY, STACK, reportOf());
    await expect(send(h, reportOf(over), stolen)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(h.builds.rows).toEqual([]);
  });

  it('does not bring back a run that came to an end already', async () => {
    const h = harness({ automatic: true });
    h.ofPullRequest();
    await send(h, reportOf());
    h.builds.rows[0].status = S.EXPIRED;
    h.images.look.mockResolvedValue({ state: 'unknown', reason: 'denied' });
    await send(h, reportOf());
    expect(h.builds.rows.map((b) => b.status)).toEqual([S.EXPIRED]);
  });

  it('refuses one signed for another stack, and none at all', async () => {
    const h = harness();
    const report = reportOf();
    await expect(
      send(h, report, previewReportToken(KEY, OTHER_APP, report)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    for (const token of [undefined, '', KEY]) {
      await expect(h.service.report(token, report)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    }
  });

  it('believes GitHub about the run, even from whoever has the key', async () => {
    const h = harness({ automatic: true });
    h.ofPullRequest({ pullRequests: [8] });
    await send(h, reportOf());
    await send(h, reportOf({ runId: '555' }));
    await send(h, reportOf({ event: 'workflow_dispatch' }));
    await send(h, reportOf({ event: 'push', pullRequest: '' }));
    expect(h.builds.rows).toEqual([]);
  });

  it('believes the registry about the image', async () => {
    const h = harness({ automatic: true });
    h.ofPullRequest();
    await send(h, reportOf({ imageDigest: FALSE_DIGEST }));
    expect(h.builds.rows[0]).toMatchObject({
      status: S.READY,
      imageDigest: DIGEST,
    });
  });

  it('takes the digest it was told only when the run is over and the registry does not answer', async () => {
    const h = harness({ automatic: true });
    const run = h.ofPullRequest({ completed: false, conclusion: null });
    h.images.look.mockResolvedValue({ state: 'unknown', reason: 'denied' });
    await send(h, reportOf());
    expect(h.builds.rows[0].status).toBe(S.BUILDING);
    expect(h.builds.rows[0].imageDigest).toBeUndefined();
    Object.assign(run, { completed: true, conclusion: 'success' });
    expect(await h.service.check(h.builds.rows[0].id)).toMatchObject({
      status: S.READY,
      image: { digest: DIGEST },
    });
  });

  it('does not make a success of a run GitHub says failed', async () => {
    const h = harness({ automatic: true });
    h.ofPullRequest({ conclusion: 'failure' });
    await send(h, reportOf());
    expect(h.builds.rows[0]).toMatchObject({ status: S.FAILED });
  });

  it('changes nothing of a build that ended, nor of a release', async () => {
    const h = harness({ automatic: true });
    h.releases.rows.push({ ...release, commitSha: NEXT });
    h.ofPullRequest();
    await send(h, reportOf());
    const before = { ...h.builds.rows[0] };
    await send(h, reportOf({ status: 'failed', imageDigest: FALSE_DIGEST }));
    expect(h.builds.rows).toEqual([
      {
        ...before,
        updatedAt: expect.any(Date),
        usedAt: expect.any(Date),
      },
    ]);
    expect([...h.written.mock.calls, ...h.updated.mock.calls]).toEqual([]);
  });

  it('is received when GitHub does not answer, and settled later', async () => {
    const h = harness();
    const { id } = await h.service.request(fromPull('7'));
    const run = h.run();
    h.github.run.mockRejectedValueOnce(new GithubUnansweredError('away'));
    await send(h, reportOf({ event: 'workflow_dispatch', runId: run.id }));
    expect((await h.service.get(id)).status).toBe(S.REQUESTED);
    expect((await h.service.check(id)).status).toBe(S.READY);
  });
});
