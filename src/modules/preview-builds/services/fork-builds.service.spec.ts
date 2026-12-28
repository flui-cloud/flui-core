jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));
jest.mock('@kubernetes/client-node', () => ({}));

import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { PreviewBuildStatus as S } from '../core/preview-build.core';
import { PreviewBuildEntity } from '../entities/preview-build.entity';
import { FakeGithub } from '../testing/fake-github';
import { ForkBuildsService } from './fork-builds.service';
import { PreviewBuildsService } from './preview-builds.service';
import { PreviewGithubService } from './preview-github.service';

const APP = '3f6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b31';
const IMAGE = 'registry.example.test/apps/x-previews';
const OF_FORKS = `registry.example.test/apps/${APP}-forks`;
const GIB = 1024 ** 3;
const HOUR = 3_600_000;

function world() {
  const hub = new FakeGithub(42, 'acme/shop');
  hub.open(9, ['api/a.ts'], { fork: true });
  const github = new PreviewGithubService({
    getOctokit: async () => hub.octokit(),
  } as never);
  const stack = { forkPreviews: { clusterId: 'c', by: 'a', at: '' } as object };
  const subject = {
    app: { id: APP, name: 'Shop', slug: 'shop', stackId: 's' },
    repository: {
      userId: 'u',
      repositoryFullName: 'acme/shop',
      owner: 'acme',
      repositoryName: 'shop',
      githubId: '42',
    },
    workflow: {
      branch: 'main',
      imageName: IMAGE,
      registryHost: 'registry.example.test' as string | null,
      automatic: true,
      forks: true,
    },
  };
  const builds = new MemoryRepository<PreviewBuildEntity>();
  Object.assign(builds, {
    createQueryBuilder: () => ({
      insert: () => ({
        values: (row: Partial<PreviewBuildEntity>) => ({
          orIgnore: () => ({
            execute: () =>
              builds.save(builds.create({ attempts: 0, ...row }) as never),
          }),
        }),
      }),
    }),
  });
  const looked: string[] = [];
  /** What is on the registry for forks, by application. */
  const kept = {
    bytes: 0,
    asked: new Set<string>(),
    versions: [] as Array<{ digest: string; tags: string[] }>,
    deleted: [] as string[],
  };
  const service = new PreviewBuildsService(
    builds as never,
    { findOne: async () => ({ imageRef: 'x/y:1', imageDigest: 'd' }) } as never,
    { subject: async () => subject } as never,
    github,
    {
      look: async (_: unknown, ref: string) => {
        looked.push(ref);
        return { state: 'there', digest: `sha256:${'c'.repeat(64)}` };
      },
      cleanUp: async () => 0,
    } as never,
    new ForkBuildsService(
      { findOne: async () => stack } as never,
      github,
      builds as never,
      {
        repositorySizeBytes: async (images: string) => {
          kept.asked.add(images);
          return kept.bytes;
        },
        listVersions: async () => kept.versions,
        deleteDigest: async (images: string, digest: string) =>
          kept.deleted.push(`${images} ${digest}`),
      } as never,
      { forkQuotaBytes: 5 * GIB } as never,
    ),
  );
  const ask = () =>
    service.request({
      applicationId: APP,
      from: 'pull_request',
      ref: '9',
      mayBeFork: true,
    });
  const refused = (code: string) =>
    expect(ask()).rejects.toMatchObject({ response: { code } });
  return { hub, stack, subject, builds, looked, kept, service, ask, refused };
}

describe('a pull request of another repository', () => {
  it('is published from what its own run left, by the file of the default branch, apart from every other image', async () => {
    const w = world();
    const { id: run } = w.hub.builtByFork(9, 'shop');
    const { sha } = w.hub.pulls.get(9);

    const { id, status } = await w.ask();
    expect(status).toBe(S.REQUESTED);
    expect(w.hub.started).toEqual([
      {
        file: 'preview-flui-shop.forks.yml',
        inputs: {
          commit: sha,
          pull_request: '9',
          request: id,
          artifact: String(70_000 + run),
        },
      },
    ]);
    w.hub.finish();
    const build = await w.service.check(id);
    expect(build).toMatchObject({ status: S.READY, fork: true });
    expect(w.looked).toEqual([`${OF_FORKS}:fork-9-${sha}`]);
    expect(await w.service.stands(build, 9)).toBe(true);
    expect(await w.service.stands({ ...build, fork: false }, 9)).toBe(false);
    w.hub.push(9, 'more');
    expect(await w.service.stands(build, 9)).toBe(false);
  });

  it('never stands for the same commit of the repository itself, nor is it handed a release', async () => {
    const w = world();
    w.hub.builtByFork(9, 'shop');
    const { id } = await w.ask();
    w.hub.finish();
    await w.service.check(id);
    const { sha } = w.hub.pulls.get(9);
    w.hub.open(10, ['api/a.ts'], { sha });
    w.builds.rows[0].status = S.READY;

    const own = await w.service.request({
      applicationId: APP,
      from: 'pull_request',
      ref: '10',
    });
    expect(own.id).not.toBe(id);
    expect(own.fork).toBe(false);
  });

  it.each([
    ['the stack does not allow it', 'PREVIEW_FORK_REFUSED'],
    ['the images are kept on GitHub', 'PREVIEW_FORK_REGISTRY'],
    ['its workflow is not there', 'PREVIEW_WORKFLOW_MISSING'],
  ])('is not built when %s', async (why, code) => {
    const w = world();
    w.hub.builtByFork(9, 'shop');
    if (code === 'PREVIEW_FORK_REFUSED') w.stack.forkPreviews = null;
    if (code === 'PREVIEW_FORK_REGISTRY')
      w.subject.workflow.registryHost = null;
    if (code === 'PREVIEW_WORKFLOW_MISSING') w.subject.workflow.forks = false;
    await w.refused(code);
    expect([w.hub.started, w.builds.rows]).toEqual([[], []]);
  });

  it.each([
    ['there is no run', undefined],
    ['its run goes on', null],
    ['somebody has to approve it', 'action_required'],
  ])('waits while %s, and leaves nothing behind', async (_, conclusion) => {
    const w = world();
    if (conclusion !== undefined) w.hub.builtByFork(9, 'shop', conclusion);
    await w.refused('PREVIEW_FORK_WAITING');
    expect([w.hub.started, w.builds.rows]).toEqual([[], []]);
  });

  type World = ReturnType<typeof world>;
  it.each<[string, string, (w: World) => void]>([
    [
      'its run failed',
      'PREVIEW_FORK_NOT_BUILT',
      (w) => {
        w.hub.runs[0].conclusion = 'failure';
      },
    ],
    [
      'its image is gone',
      'PREVIEW_FORK_NOT_BUILT',
      (w) => {
        w.hub.artifacts[0].expired = true;
      },
    ],
    [
      'its image is too large',
      'PREVIEW_FORK_NOT_BUILT',
      (w) => {
        w.hub.artifacts[0].size_in_bytes = 2 ** 40;
      },
    ],
    [
      'the run is of a third repository',
      'PREVIEW_FORK_WAITING',
      (w) => {
        w.hub.runs[0].of.repositoryId = 99;
      },
    ],
    [
      'the run is of a branch of the repository',
      'PREVIEW_FORK_WAITING',
      (w) => {
        w.hub.runs[0].of.repositoryId = 42;
      },
    ],
    [
      'the run is of another file',
      'PREVIEW_FORK_WAITING',
      (w) => {
        w.hub.runs[0].path = '.github/workflows/preview-flui-shop.yml';
      },
    ],
    [
      'the run is of a commit before',
      'PREVIEW_FORK_WAITING',
      (w) => {
        w.hub.push(9, 'later');
      },
    ],
    [
      'it was closed',
      'PREVIEW_PULL_REQUEST_CLOSED',
      (w) => {
        w.hub.close(9);
      },
    ],
    [
      'the repository was moved',
      'PREVIEW_REPOSITORY_CHANGED',
      (w) => {
        Object.assign(w.hub, { fullName: 'other/shop' });
      },
    ],
    [
      'another repository took the name',
      'PREVIEW_REPOSITORY_CHANGED',
      (w) => {
        Object.assign(w.hub, { id: 77 });
      },
    ],
  ])('is not published when %s', async (_, code, change) => {
    const w = world();
    w.hub.builtByFork(9, 'shop');
    change(w);
    await w.refused(code);
    expect([w.hub.started, w.builds.rows]).toEqual([[], []]);
  });

  it('gets in no other way: by its commit, its branch, or refs/pull', async () => {
    const w = world();
    const { sha } = w.hub.builtByFork(9, 'shop').of && w.hub.pulls.get(9);
    for (const asked of [
      { from: 'commit', ref: sha },
      { from: 'commit', ref: sha.slice(0, 9) },
      { from: 'commit', ref: sha, branch: 'refs/pull/9/head' },
      { from: 'commit', ref: 'refs/pull/9/head' },
      { from: 'branch', ref: 'refs/pull/9/head' },
      { from: 'branch', ref: 'pull/9/head' },
    ] as const) {
      await expect(
        w.service.request({ applicationId: APP, mayBeFork: true, ...asked }),
      ).rejects.toMatchObject({ status: 404 });
    }
    await expect(
      w.service.request({
        applicationId: APP,
        from: 'pull_request',
        ref: '9',
      }),
    ).rejects.toMatchObject({ response: { code: 'PREVIEW_FORK_REFUSED' } });
    await expect(
      w.service.built({ applicationId: APP, from: 'pull_request', ref: '9' }),
    ).rejects.toMatchObject({ response: { code: 'PREVIEW_FORK_REFUSED' } });
    expect(w.hub.started).toEqual([]);
  });

  describe('and the room it takes', () => {
    const before = (
      w: ReturnType<typeof world>,
      n: number,
      over: object = {},
    ) =>
      Array.from({ length: n }, (_, i) =>
        w.builds.rows.push({
          id: `b${w.builds.rows.length}`,
          applicationId: APP,
          commitSha: String(i).padStart(40, '0'),
          pullRequest: 9,
          fork: true,
          status: S.FAILED,
          createdAt: new Date(Date.now() - HOUR),
          ...over,
        } as never),
      );

    it('is asked before anything is published, with those going on counted at their most', async () => {
      const w = world();
      w.hub.builtByFork(9, 'shop');
      before(w, 1, { status: S.READY });
      w.kept.bytes = 4.5 * GIB;
      await w.refused('PREVIEW_FORK_WAITING');
      expect(w.hub.started).toEqual([]);
      expect(w.kept.asked).toEqual(new Set([`${APP}-forks`]));
      w.kept.bytes = 2.5 * GIB;
      before(w, 2, { status: S.BUILDING });
      await w.refused('PREVIEW_FORK_WAITING');
      w.kept.bytes = 2 * GIB;
      expect((await w.ask()).status).toBe(S.REQUESTED);
    });

    it.each([
      ['ten of one pull request', 9, 10],
      ['thirty of all of them', 8, 30],
    ])('is no more than %s in a day', async (_, pullRequest, most) => {
      const w = world();
      w.hub.builtByFork(9, 'shop');
      before(w, most - 1, { pullRequest });
      before(w, 40, { createdAt: new Date(Date.now() - 25 * HOUR) });
      before(w, 40, { fork: false });
      expect((await w.ask()).status).toBe(S.REQUESTED);
      w.hub.push(9, 'next');
      w.hub.builtByFork(9, 'shop');
      before(w, 1, { pullRequest });
      await w.refused('PREVIEW_FORK_WAITING');
      expect(w.hub.started).toHaveLength(1);
    });

    it('is given back a day after an image was last handed to somebody', async () => {
      const w = world();
      const old = new Date(Date.now() - 25 * HOUR);
      const ready = { status: S.READY, createdAt: old };
      before(w, 1, { ...ready, imageDigest: 'd1', usedAt: old });
      before(w, 1, {
        ...ready,
        commitSha: 'e'.repeat(40),
        imageDigest: 'd2',
        usedAt: new Date(),
      });
      w.kept.versions = [
        { digest: 'd1', tags: [`fork-9-${'0'.repeat(40)}`] },
        { digest: 'd2', tags: [`fork-9-${'e'.repeat(40)}`] },
        { digest: 'd3', tags: ['of-nobody'] },
      ];
      const forks = (w.service as any).forks as ForkBuildsService;
      expect(await forks.tidy()).toBe(2);
      expect(w.kept.deleted).toEqual([`${APP}-forks d1`, `${APP}-forks d3`]);
      expect(w.builds.rows.map((b) => b.status)).toEqual([S.EXPIRED, S.READY]);
    });
  });

  it('is published from what its last attempt left', async () => {
    const w = world();
    const run = w.hub.builtByFork(9, 'shop');
    const [first] = w.hub.artifacts;
    first.created_at = '2026-01-01T00:10:00Z';
    run.startedAt = '2026-01-03T00:00:00Z';
    await w.refused('PREVIEW_FORK_NOT_BUILT');
    w.hub.artifacts.push(
      { ...first, id: 7, created_at: '2026-01-03T00:10:00Z' },
      { ...first, id: 8, created_at: '2026-01-03T00:20:00Z', expired: true },
    );
    await w.ask();
    expect(w.hub.started[0].inputs.artifact).toBe('7');
  });
});
