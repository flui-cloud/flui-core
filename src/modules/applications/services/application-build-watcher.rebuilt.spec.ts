jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ApplicationBuildWatcherService } from './application-build-watcher.service';

const APP_ID = '11111111-1111-4111-8111-111111111111';
const IMAGE = `api.example.test/apps/${APP_ID}:bbbbbbb`;
const THEN = `sha256:${'1'.repeat(64)}`;
const NOW = `sha256:${'2'.repeat(64)}`;
const at = (minute: number) => new Date(Date.UTC(2026, 10, 26, 10, minute));

/** The periodic check meeting the build an application already runs. */
function setup(options: {
  /** Null: this run is met for the first time. */
  recorded?: object | null;
  endedAt?: Date;
  runStartedAt?: Date;
  releases?: object[];
  tagIs?: string | null;
  app?: object;
}) {
  const row = {
    id: 'b2',
    externalRunId: '200',
    commitSha: 'b'.repeat(40),
    status: 'COMPLETED',
    imageRef: IMAGE,
    completedAt: at(5),
    ...options.recorded,
  };
  const saved: object[] = [];
  let known = options.recorded !== null;
  const releases = options.releases ?? [];
  const qb: Record<string, unknown> = {
    getOne: async () => null,
    getCount: async () => releases.length,
    getRawMany: async () => releases,
  };
  for (const step of [
    'where',
    'andWhere',
    'orderBy',
    'addOrderBy',
    'leftJoin',
    'select',
    'addSelect',
  ])
    qb[step] = () => qb;
  const app = {
    id: APP_ID,
    name: 'shop',
    slug: 'shop',
    userId: 'u1',
    status: 'running',
    deployOnPush: true,
    lastDeployedAt: at(6),
    imageRef: IMAGE,
    imageRegistryHost: 'api.example.test',
    sourceConfig: { type: 'git_build', repositoryId: 'r1', branch: 'main' },
    ...options.app,
  };
  const release = jest.fn(async (..._args: unknown[]) => undefined);
  const digestOfTag = jest.fn(async () => options.tagIs ?? null);
  const readManifestAtCommit = jest.fn(async () => null);
  const watcher = new (ApplicationBuildWatcherService as unknown as new (
    ...args: unknown[]
  ) => ApplicationBuildWatcherService)(
    {
      findById: async () => app,
      findAwaitingBuild: async () => [],
      findLiveGitBuildApps: async () => [app],
      withAppTurn: (_id: string, work: () => unknown) => work(),
    },
    {
      findOwnedById: async () => ({
        owner: 'acme',
        repositoryName: 'shop',
        defaultBranch: 'main',
      }),
    },
    {
      getLatestWorkflowRun: async () => ({
        runId: '200',
        status: 'completed',
        conclusion: 'success',
        headSha: 'b'.repeat(40),
        runStartedAt: options.runStartedAt ?? at(1),
        updatedAt: options.endedAt ?? at(30),
      }),
    },
    { triggerDeployWithImage: release },
    { emitBuildCompleted: jest.fn() },
    { recordImage: jest.fn(async () => undefined), digestOfTag },
    { createQueryBuilder: () => qb },
    {
      createQueryBuilder: () => qb,
      find: async () => [],
      findOne: async () => (known ? row : null),
      create: (created: object) => created,
      save: async (created: object) => {
        known = true;
        saved.push(created);
        return Object.assign(row, created);
      },
      update: async (_id: string, patch: object) => {
        Object.assign(row, patch);
      },
    },
    { readManifestAtCommit, applyManifest: jest.fn() },
  );
  jest
    .spyOn(watcher as never, 'confirmRecordedBuilds')
    .mockResolvedValue(undefined as never);
  return {
    tick: () => watcher.reconcileAll(),
    release,
    digestOfTag,
    row,
    saved,
  };
}

const ran = (ranDigest: string | null, atRelease = true) => ({
  askedDigest: null,
  ranDigest,
  atRelease,
});

describe('the periodic check, on the build an application already runs', () => {
  it('asks nobody anything while the build was not run again', async () => {
    const t = setup({ releases: [ran(THEN)], tagIs: NOW });
    await t.tick();
    expect(t.digestOfTag).not.toHaveBeenCalled();
    expect(t.release).not.toHaveBeenCalled();
  });

  it('releases it once when it was run again and built something else', async () => {
    const releases: object[] = [ran(THEN)];
    const t = setup({ runStartedAt: at(20), releases, tagIs: NOW });
    await t.tick();
    expect(t.release).toHaveBeenCalledWith(
      APP_ID,
      `${IMAGE}@${NOW}`,
      'u1',
      expect.objectContaining({ builtDigest: NOW }),
    );
    releases.unshift({ ...ran(NOW), askedDigest: NOW });
    await t.tick();
    expect(t.release).toHaveBeenCalledTimes(1);
    expect(t.digestOfTag).toHaveBeenCalledTimes(2);
  });

  it('comes back to a content reported while another release was running', async () => {
    const t = setup({
      recorded: { imageDigest: NOW },
      releases: [ran(THEN)],
      tagIs: NOW,
    });
    await t.tick();
    expect(t.release).toHaveBeenCalledTimes(1);
  });

  it('releases what a new run built on the same commit, though nobody reported it', async () => {
    const t = setup({
      recorded: null,
      runStartedAt: at(20),
      releases: [ran(THEN)],
      tagIs: NOW,
    });
    await t.tick();
    expect(t.release).toHaveBeenCalledWith(
      APP_ID,
      `${IMAGE}@${NOW}`,
      'u1',
      expect.objectContaining({ builtDigest: NOW }),
    );
    expect(t.saved).toContainEqual(
      expect.objectContaining({ externalRunId: '200' }),
    );
  });

  it('asks again about a run just met when the registry did not answer, and not for ever', async () => {
    const lately = new Date();
    const t = setup({
      recorded: { imageDigest: null },
      endedAt: lately,
      runStartedAt: at(1),
      releases: [ran(THEN)],
      tagIs: NOW,
    });
    await t.tick();
    expect(t.release).toHaveBeenCalledTimes(1);

    const old = setup({
      recorded: { imageDigest: null },
      releases: [ran(THEN)],
      tagIs: NOW,
    });
    await old.tick();
    expect(old.digestOfTag).not.toHaveBeenCalled();
  });

  it('releases a third content after the second one failed', async () => {
    const failed = `sha256:${'3'.repeat(64)}`;
    const t = setup({
      runStartedAt: at(20),
      releases: [
        { askedDigest: failed, ranDigest: null, atRelease: true },
        ran(THEN),
      ],
      tagIs: NOW,
    });
    await t.tick();
    expect(t.release).toHaveBeenCalledTimes(1);
  });

  it('releases nothing after an update when it meets for the first time the run that is live', async () => {
    const t = setup({
      recorded: null,
      releases: [ran(THEN, false)],
      tagIs: NOW,
    });
    await t.tick();
    await t.tick();
    expect(t.release).not.toHaveBeenCalled();
  });

  it.each([
    ['releases made before contents were recorded', [ran(null, false)]],
    ['a content read only after the update', [ran(THEN, false)]],
  ])(
    'releases nothing after an update of Flui, with only %s to compare with',
    async (_what, releases) => {
      const t = setup({ runStartedAt: at(20), releases, tagIs: NOW });
      await t.tick();
      await t.tick();
      expect(t.release).not.toHaveBeenCalled();
      expect(t.digestOfTag).toHaveBeenCalledTimes(1);
    },
  );

  it('leaves a new content waiting when automatic releases are off', async () => {
    const t = setup({
      app: { deployOnPush: false },
      runStartedAt: at(20),
      releases: [ran(THEN)],
      tagIs: NOW,
    });
    await t.tick();
    expect(t.release).not.toHaveBeenCalled();
    expect(t.row).toMatchObject({ imageDigest: NOW, completedAt: at(30) });
  });
});
