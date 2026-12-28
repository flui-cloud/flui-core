jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { SupersededBuildsService } from './superseded-builds.service';

const build = (run: number) => ({
  externalRunId: String(run),
  imageRef: `shop:${run}`,
  commitSha: `c${run}`,
  completedAt: null,
});

/** `on` is the image running, `built` the runs on record. */
async function list(on: string, built: number[], caller = 'u1') {
  const newest = built.length ? build(Math.max(...built)) : null;
  const qb: Record<string, unknown> = { getOne: async () => newest };
  for (const step of ['where', 'andWhere', 'orderBy', 'addOrderBy'])
    qb[step] = () => qb;
  const release = { at: new Date(), rollback: true, by: 'Ada', origin: 'user' };
  const service = new SupersededBuildsService(
    {
      findLiveGitBuildApps: async () => [
        {
          id: 'a1',
          name: 'shop',
          clusterId: 'c1',
          userId: 'u1',
          imageRef: on,
          sourceConfig: { type: 'git_build', branch: 'main' },
        },
      ],
      findLastReleases: async (ids: string[]) =>
        new Map(ids.map((id) => [id, release])),
    } as never,
    {} as never,
    {
      filterReadable: async (
        user: { userId: string },
        apps: { userId: string }[],
      ) => apps.filter((app) => app.userId === user.userId),
    } as never,
    {
      createQueryBuilder: () => qb,
      findOne: async ({ where }: { where: { imageRef: string } }) =>
        built.map(build).find((b) => b.imageRef === where.imageRef) ?? null,
    } as never,
  );
  return {
    all: await service.list({ userId: caller } as never),
    elsewhere: await service.list({ userId: caller } as never, 'c2'),
  };
}

describe('applications that run a superseded build', () => {
  it('are those behind the newest build of their branch, with who released last', async () => {
    // As text, run 9 would come after run 10.
    const { all, elsewhere } = await list('shop:9', [9, 10]);
    expect(all).toEqual([
      expect.objectContaining({
        applicationId: 'a1',
        running: { imageRef: 'shop:9', commitSha: 'c9', finishedAt: null },
        newest: { imageRef: 'shop:10', commitSha: 'c10', finishedAt: null },
        lastRelease: expect.objectContaining({ by: 'Ada', rollback: true }),
      }),
    ]);
    expect(elsewhere).toEqual([]);
  });

  it('say so when the build they run is not on record', async () => {
    const { all } = await list('shop:latest', [10]);
    expect(all).toEqual([expect.objectContaining({ running: null })]);
  });

  it.each([
    ['run the newest build', 'shop:10', [9, 10]],
    [
      'run it by its exact content',
      `shop:10@sha256:${'a'.repeat(64)}`,
      [9, 10],
    ],
    ['have no build on record', 'shop:9', []],
  ])('are not those that %s', async (_what, on, built) => {
    expect((await list(on, built)).all).toEqual([]);
  });

  it('are only those the caller can see', async () => {
    expect((await list('shop:9', [9, 10], 'u2')).all).toEqual([]);
  });
});
