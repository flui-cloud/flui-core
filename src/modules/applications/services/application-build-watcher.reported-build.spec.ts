jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { originalStopped } from '../../stacks/stack-errors';
import { ApplicationBuildWatcherService } from './application-build-watcher.service';
import {
  NEVER_QUEUED_MESSAGE,
  ReleaseOvertakenError,
} from './application-deploy.service';
import { ReportedBuild } from '../utils/github-build-rows';

const APP_ID = '11111111-1111-4111-8111-111111111111';
const HOST = 'api.example.test';
const COMMIT = 'b'.repeat(40);
const IMAGE = `${HOST}/apps/${APP_ID}:bbbbbbb`;

type Row = Record<string, unknown> & { id: string };

const RUN = {
  runId: '200',
  runNumber: 20,
  event: 'push',
  headBranch: 'main',
  headSha: COMMIT,
  status: 'in_progress',
  conclusion: null,
  url: 'https://github.test/run/200',
  runStartedAt: null,
  updatedAt: null,
};

function setup(
  options: {
    app?: object;
    run?: object | null;
    github?: Error;
    repository?: null;
    newest?: object;
    active?: object;
    rolledOut?: number;
    /** Earlier releases of the tag, newest first. */
    releases?: object[];
    /** What the registry says the tag means now. */
    tagIs?: string | null;
  } = {},
) {
  const app = {
    id: APP_ID,
    name: 'shop',
    slug: 'shop',
    userId: 'u1',
    status: 'running',
    deployOnPush: true,
    lastDeployedAt: new Date(),
    desiredImageGeneration: 4,
    imageRef: `${HOST}/apps/${APP_ID}:aaaaaaa`,
    imageRegistryHost: HOST,
    buildStartedAt: undefined as Date | undefined,
    sourceConfig: { type: 'git_build', repositoryId: 'r1', branch: 'main' },
    ...options.app,
  };
  const rows: Row[] = [];
  const appUpdates: object[] = [];
  /** One turn at a time, and what was done without having it. */
  let held = false;
  let queue: Promise<unknown> = Promise.resolve();
  const loose: string[] = [];
  const github = {
    getWorkflowRunStatus: jest.fn(async () => {
      throw options.github ?? new Error('no');
    }),
    findReportedRun: jest.fn(async () => {
      if (options.github) throw options.github;
      return options.run === null ? null : { ...RUN, ...options.run };
    }),
  };
  const asks: { clause: string; params?: object }[] = [];
  const query = () => {
    const asked: string[] = [];
    const qb: Record<string, unknown> = {
      getOne: async () =>
        (asked.some((c) => c.includes('exceptRunId'))
          ? options.newest
          : (options.active ?? rows.find((r) => r.status === 'PENDING'))) ??
        null,
      getCount: async () => options.releases?.length ?? options.rolledOut ?? 0,
      getRawMany: async () => options.releases ?? [],
      getMany: async () =>
        rows.filter(
          (r) => r.status === 'PENDING' && !r.event && r.errorMessage,
        ),
    };
    qb.execute = async () => ({ affected: 0 });
    for (const step of [
      'where',
      'andWhere',
      'orderBy',
      'addOrderBy',
      'limit',
      'update',
      'set',
      'leftJoin',
      'select',
      'addSelect',
    ])
      qb[step] = (clause: string, params?: object) => {
        asked.push(clause);
        asks.push({ clause, params });
        return qb;
      };
    return qb;
  };
  const deploy = {
    triggerDeployWithImage: jest.fn(async (..._args: unknown[]) => {
      if (!held) loose.push('release');
    }),
  };
  const source = {
    readManifestAtCommit: jest.fn(async (_id: string, sha: string) => {
      if (held) loose.push('read');
      return { sha };
    }),
    applyManifest: jest.fn(async (..._args: unknown[]) => {
      if (!held) loose.push('manifest');
    }),
  };
  const images = {
    recordImage: jest.fn(async () => undefined),
    digestOfTag: jest.fn(async () => {
      if (held) loose.push('registry');
      return options.tagIs ?? null;
    }),
  };
  const events = { emitBuildCompleted: jest.fn(), emitBuildFailed: jest.fn() };
  const apps = {
    findById: jest.fn(async () => app),
    findAwaitingBuild: async (): Promise<object[]> => [],
    findLiveGitBuildApps: async () => [],
    withAppTurn: (_id: string, work: () => Promise<unknown>) => {
      const turn = queue.then(async () => {
        held = true;
        try {
          return await work();
        } finally {
          held = false;
        }
      });
      queue = turn.catch(() => undefined);
      return turn;
    },
    update: async (_id: string, patch: object) => {
      appUpdates.push(patch);
    },
    updateUnlessDeleting: async (_id: string, patch: object) => {
      if (app.status === 'deleting') return false;
      appUpdates.push(patch);
      return true;
    },
  };
  const watcher = new (ApplicationBuildWatcherService as unknown as new (
    ...args: unknown[]
  ) => ApplicationBuildWatcherService)(
    apps,
    {
      findOwnedById: async () =>
        options.repository === null
          ? null
          : {
              userId: 'cli-bootstrap',
              owner: 'acme',
              repositoryName: 'shop',
              repositoryFullName: 'acme/shop',
              defaultBranch: 'main',
            },
    },
    github,
    deploy,
    events,
    images,
    { createQueryBuilder: query },
    {
      createQueryBuilder: query,
      findOne: async ({ where }: { where: Record<string, unknown> }) =>
        rows.find((r) =>
          typeof where.externalRunId === 'string'
            ? r.externalRunId === where.externalRunId
            : r.commitSha === where.commitSha && !r.externalRunId,
        ) ?? null,
      create: (row: object) => row,
      save: async (row: object) => {
        const saved = {
          id: `b${rows.length + 1}`,
          createdAt: new Date(),
          ...row,
        };
        if (!held) loose.push('row');
        rows.push(saved);
        return saved;
      },
      update: async (id: string, patch: object) => {
        Object.assign(rows.find((r) => r.id === id) ?? {}, patch);
      },
    },
    source,
  );
  const report = (more: Partial<ReportedBuild> = {}) =>
    watcher.handleReportedBuild(app as never, {
      outcome: 'success',
      commitSha: COMMIT,
      branch: 'main',
      imageRef: IMAGE,
      runId: '200',
      refType: 'branch',
      ...more,
    });
  return {
    app,
    apps,
    report,
    watcher,
    github,
    deploy,
    source,
    images,
    events,
    rows,
    appUpdates,
    asks,
    loose,
  };
}

describe('a build a workflow reports', () => {
  it('is released when the application follows its branch', async () => {
    const t = setup();
    await t.report();
    expect(t.source.readManifestAtCommit).toHaveBeenCalledWith(
      APP_ID,
      COMMIT,
      'main',
    );
    expect(t.source.applyManifest).toHaveBeenCalledWith(APP_ID, COMMIT, {
      sha: COMMIT,
    });
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledWith(
      APP_ID,
      IMAGE,
      'u1',
      { buildId: 'b1', origin: 'push', expectedGeneration: 4 },
    );
    expect(t.rows[0]).toMatchObject({
      status: 'COMPLETED',
      runNumber: 20,
      event: 'push',
      refType: 'branch',
      externalRunId: '200',
    });
  });

  it('is accepted from a workflow that sends no run and no kind of ref', async () => {
    const t = setup();
    await t.report({ runId: null, refType: null });
    expect(t.github.findReportedRun).toHaveBeenCalledWith(
      'u1',
      'acme',
      'shop',
      expect.objectContaining({ runId: undefined, commitSha: COMMIT }),
    );
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['automatic releases are off', { app: { deployOnPush: false } }, {}],
    [
      'the application is stopped and automatic releases are off',
      { app: { status: 'stopped', deployOnPush: false } },
      {},
    ],
    [
      'its last release failed and automatic releases are off',
      { app: { status: 'failed', deployOnPush: false } },
      {},
    ],
    [
      'a more recent build was accepted first',
      {
        newest: { externalRunId: '201', runNumber: 21, commitSha: 'c' },
      },
      {},
    ],
    [
      'it comes from a tag',
      { run: { headBranch: 'v1.2.0' } },
      { branch: 'v1.2.0', refType: 'tag' },
    ],
    [
      'it comes from another branch',
      { run: { headBranch: 'try' } },
      { branch: 'try' },
    ],
    ['the application is being deleted', { app: { status: 'deleting' } }, {}],
    ['it was already released once', { rolledOut: 1 }, {}],
  ] as [string, object, Partial<ReportedBuild>][])(
    'stays available without being released when %s',
    async (_why, options, more) => {
      const t = setup(options);
      await t.report(more);
      expect(t.deploy.triggerDeployWithImage).not.toHaveBeenCalled();
      expect(t.source.applyManifest).not.toHaveBeenCalled();
      expect(t.rows[0]).toMatchObject({ status: 'COMPLETED' });
      expect(t.images.recordImage).toHaveBeenCalledWith(
        expect.objectContaining({ released: false }),
      );
    },
  );

  it('is the first release even with automatic releases off', async () => {
    const t = setup({
      app: {
        status: 'awaiting_build',
        lastDeployedAt: null,
        deployOnPush: false,
      },
    });
    await t.report();
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledWith(
      APP_ID,
      IMAGE,
      'u1',
      expect.objectContaining({ origin: 'ci' }),
    );
  });

  it('is released when it is the one somebody asked for, automatic releases off', async () => {
    const t = setup({
      app: {
        status: 'awaiting_build',
        workflowRunId: '200',
        deployOnPush: false,
      },
    });
    await t.report();
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledTimes(1);
  });

  it('is taken, and released by the next check, when its application is stopped for a copy of its data', async () => {
    const t = setup({
      app: {
        status: 'awaiting_build',
        workflowRunId: '200',
        deployOnPush: false,
      },
    });
    const { triggerDeployWithImage } = t.deploy;
    triggerDeployWithImage.mockRejectedValueOnce(
      originalStopped(new Date().toISOString()),
    );
    await expect(t.report()).resolves.toBeUndefined();
    expect(t.rows[0].status).toBe('COMPLETED');
    t.github.getWorkflowRunStatus.mockResolvedValue({
      ...RUN,
      status: 'completed',
      conclusion: 'success',
    } as never);
    await t.watcher.reconcileBuildStatus(t.app as never);
    expect(triggerDeployWithImage).toHaveBeenCalledTimes(2);
    expect(triggerDeployWithImage.mock.calls[1][1]).toBe(IMAGE);
  });

  it('waits its turn when somebody asked for another one', async () => {
    const t = setup({
      app: {
        status: 'awaiting_build',
        workflowRunId: '201',
        deployOnPush: false,
      },
    });
    await t.report();
    expect(t.deploy.triggerDeployWithImage).not.toHaveBeenCalled();
  });

  it('is still the one somebody asked for after the wait for it ran out', async () => {
    const t = setup({
      app: { status: 'failed', workflowRunId: '200', deployOnPush: false },
      rolledOut: 1,
    });
    await t.report();
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledWith(
      APP_ID,
      IMAGE,
      'u1',
      expect.objectContaining({ origin: 'ci' }),
    );
  });

  it('is not the one somebody asked for because the application failed for another reason', async () => {
    const t = setup({
      app: { status: 'failed', workflowRunId: '150', deployOnPush: false },
    });
    await t.report();
    expect(t.deploy.triggerDeployWithImage).not.toHaveBeenCalled();
  });

  it('is released for an application nobody owns, asking GitHub as whoever connected the repository', async () => {
    const t = setup({ app: { userId: null } });
    await t.report();
    expect((t.github.findReportedRun.mock.calls as unknown[][])[0][0]).toBe(
      'cli-bootstrap',
    );
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledTimes(1);
  });

  it('counts a deploy that failed as no release, so running the build again releases it', async () => {
    const t = setup();
    await t.report();
    const asked = t.asks.map((a) => a.clause).join('\n');
    expect(asked).toMatch(/op\.status <> :failed/);
    expect(t.asks).toContainEqual({
      clause: 'op.errorMessage IS DISTINCT FROM :neverQueued',
      params: { neverQueued: NEVER_QUEUED_MESSAGE },
    });
  });

  it('is decided and released in the application’s turn, and reads GitHub before taking it', async () => {
    const t = setup();
    await t.report();
    expect(t.source.readManifestAtCommit).toHaveBeenCalledTimes(1);
    expect(t.loose).toEqual([]);
  });

  it('looks again at the application once its turn has come', async () => {
    const t = setup();
    t.apps.findById.mockResolvedValue({ ...t.app, status: 'deleting' });
    await t.report();
    expect(t.deploy.triggerDeployWithImage).not.toHaveBeenCalled();
  });

  it('leaves the stored configuration alone when a more recent build came while it was being read', async () => {
    const options: Parameters<typeof setup>[0] = {};
    const t = setup(options);
    t.source.readManifestAtCommit.mockImplementationOnce(async (_id, sha) => {
      options.newest = { externalRunId: '201', runNumber: 21, commitSha: 'c' };
      return { sha };
    });
    await t.report();
    expect(t.source.readManifestAtCommit).toHaveBeenCalled();
    expect(t.source.applyManifest).not.toHaveBeenCalled();
    expect(t.deploy.triggerDeployWithImage).not.toHaveBeenCalled();
  });

  it('is recorded once when it is noticed twice at the same moment', async () => {
    const t = setup();
    await Promise.all([t.report(), t.report()]);
    expect(t.rows).toHaveLength(1);
  });

  it('decides again when another release came in between, and gives way to the same build', async () => {
    const t = setup();
    t.deploy.triggerDeployWithImage.mockRejectedValueOnce(
      new ReleaseOvertakenError(),
    );
    t.apps.findById
      .mockResolvedValueOnce(t.app)
      .mockResolvedValueOnce({ ...t.app, imageRef: IMAGE });
    await t.report();
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledTimes(1);
  });
});

describe('a build run again on the same commit', () => {
  const THEN = `sha256:${'1'.repeat(64)}`;
  const NOW = `sha256:${'2'.repeat(64)}`;
  const live = { app: { imageRef: IMAGE } };
  const ran = (ranDigest: string | null, more: object = {}) => ({
    askedDigest: null,
    ranDigest,
    atRelease: true,
    ...more,
  });

  it('is a new version when its content is another one, and is released by that content', async () => {
    const t = setup({ ...live, releases: [ran(THEN)], tagIs: NOW });
    await t.report({ imageDigest: NOW });
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledTimes(1);
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledWith(
      APP_ID,
      `${IMAGE}@${NOW}`,
      'u1',
      expect.objectContaining({ builtDigest: NOW, origin: 'push' }),
    );
    expect(t.loose).toEqual([]);
  });

  it('is compared by what the registry holds, not by what the workflow says', async () => {
    const t = setup({ ...live, releases: [ran(THEN)], tagIs: THEN });
    await t.report({ imageDigest: NOW });
    expect(t.deploy.triggerDeployWithImage).not.toHaveBeenCalled();
  });

  it.each([
    ['its content is the one that runs', [ran(NOW)], NOW],
    [
      'its content was already asked for',
      [ran(null, { askedDigest: NOW })],
      NOW,
    ],
    ['nobody knows what ran before', [ran(null)], NOW],
  ])('causes no release when %s', async (_why, releases, tagIs) => {
    const t = setup({ ...live, releases, tagIs });
    await t.report({ imageDigest: NOW });
    expect(t.deploy.triggerDeployWithImage).not.toHaveBeenCalled();
    expect(t.rows[0]).toMatchObject({ status: 'COMPLETED' });
  });

  it('is released by what its workflow says when the registry does not answer', async () => {
    const t = setup({ ...live, releases: [ran(THEN)], tagIs: null });
    await t.report({ imageDigest: NOW });
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledWith(
      APP_ID,
      `${IMAGE}@${NOW}`,
      'u1',
      expect.objectContaining({ builtDigest: NOW }),
    );
  });

  it('replaces the running content when somebody asked for it, though the tag is the same', async () => {
    const t = setup({
      app: {
        ...live.app,
        status: 'awaiting_build',
        workflowRunId: '200',
        deployOnPush: false,
      },
      releases: [ran(THEN)],
      tagIs: NOW,
    });
    await t.report({ imageDigest: NOW });
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledWith(
      APP_ID,
      `${IMAGE}@${NOW}`,
      'u1',
      expect.objectContaining({ origin: 'ci' }),
    );
  });

  it('does not ask the registry about a build released for the first time', async () => {
    const t = setup();
    await t.report({ imageDigest: NOW });
    expect(t.images.digestOfTag).not.toHaveBeenCalled();
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledWith(
      APP_ID,
      IMAGE,
      'u1',
      expect.objectContaining({ builtDigest: NOW }),
    );
  });
});

describe('a build that failed', () => {
  it('leaves an application that is live as it is', async () => {
    const t = setup();
    await t.report({ outcome: 'failed', imageRef: null });
    expect(t.appUpdates).toEqual([]);
    expect(t.rows[0]).toMatchObject({ status: 'FAILED', runNumber: 20 });
    expect(t.events.emitBuildFailed).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['never had a release', null],
    ['is live', new Date()],
  ])(
    'is told to whoever asked for it, on an application that %s',
    async (_what, lastDeployedAt) => {
      const t = setup({
        app: { status: 'awaiting_build', lastDeployedAt, workflowRunId: '200' },
      });
      await t.report({ outcome: 'failed', imageRef: null });
      expect(t.appUpdates).toEqual([
        {
          status: 'failed',
          reconciliationError: expect.stringContaining('/run/200'),
        },
      ]);
    },
  );
});

describe('an application that is being deleted', () => {
  it('is not brought back by a build that fails', async () => {
    const t = setup({
      app: { status: 'awaiting_build', workflowRunId: '200' },
    });
    const { updateUnlessDeleting } = t.apps;
    t.apps.updateUnlessDeleting = async (id: string, patch: object) => {
      t.app.status = 'deleting';
      return updateUnlessDeleting(id, patch);
    };
    await t.report({ outcome: 'failed', imageRef: null });
    expect(t.appUpdates).toEqual([]);
  });
});

describe('what GitHub says about a reported build', () => {
  it('wins over the report once the run has ended', async () => {
    const t = setup({ run: { status: 'completed', conclusion: 'failure' } });
    await t.report();
    expect(t.deploy.triggerDeployWithImage).not.toHaveBeenCalled();
    expect(t.rows[0]).toMatchObject({ status: 'FAILED' });
  });

  it('drops a build it does not know', async () => {
    const t = setup({ run: null });
    await t.report();
    expect(t.rows).toEqual([]);
    expect(t.deploy.triggerDeployWithImage).not.toHaveBeenCalled();
  });

  it('keeps a build it does not list yet, when the workflow did not say which run it was', async () => {
    const t = setup({ run: null });
    await t.report({ runId: null, refType: null });
    expect(t.rows[0]).toMatchObject({
      status: 'PENDING',
      errorMessage: expect.stringContaining('does not list'),
    });
  });

  it.each([
    [401, /no longer accepts/],
    [403, /does not let Flui/],
    [404, /can no longer see acme\/shop/],
    [502, /did not answer/],
  ])(
    'leaves the build on record with the reason when it answers %i',
    async (status, reason) => {
      const t = setup({
        github: Object.assign(new Error('no'), { status }),
      });
      await t.report();
      expect(t.deploy.triggerDeployWithImage).not.toHaveBeenCalled();
      expect(t.rows[0]).toMatchObject({
        status: 'PENDING',
        commitSha: COMMIT,
        errorMessage: expect.stringMatching(reason),
      });
    },
  );

  it('leaves the build on record when the repository is no longer connected', async () => {
    const t = setup({ repository: null });
    await t.report();
    expect(t.rows[0]).toMatchObject({
      status: 'PENDING',
      errorMessage: expect.stringContaining('no longer connected'),
    });
  });

  it('is left alone until the time it gave, and only for the account it gave it to', async () => {
    const options: Parameters<typeof setup>[0] = {
      github: Object.assign(new Error('rate limit'), {
        status: 403,
        response: {
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600),
          },
        },
      }),
    };
    const t = setup(options);
    await t.report();
    await t.report({ runId: '201' });
    expect(t.github.findReportedRun).toHaveBeenCalledTimes(1);
    expect(t.rows).toHaveLength(2);
    expect(t.rows[1].errorMessage).toMatch(/asked Flui to wait/);

    delete options.github;
    const other = { ...t.app, userId: 'u2' } as never;
    await t.watcher.handleReportedBuild(other, {
      outcome: 'success',
      commitSha: COMMIT,
      branch: 'main',
      imageRef: IMAGE,
      runId: '202',
      refType: 'branch',
    });
    expect(t.github.findReportedRun).toHaveBeenCalledTimes(2);
  });

  it('does not let the wait for a build it has not confirmed run out', async () => {
    const long = new Date(Date.now() - 45 * 60 * 1000);
    const t = setup({
      app: {
        status: 'awaiting_build',
        workflowRunId: '200',
        buildStartedAt: long,
      },
      github: new Error('503'),
    });
    await t.report();
    t.apps.findAwaitingBuild = async () => [t.app] as never;
    await t.watcher.reconcileAll();
    expect(t.appUpdates).not.toContainEqual(
      expect.objectContaining({ status: 'failed' }),
    );

    t.app.buildStartedAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await t.watcher.reconcileAll();
    expect(t.appUpdates).toContainEqual(
      expect.objectContaining({
        status: 'failed',
        reconciliationError: expect.stringContaining('did not answer'),
      }),
    );
  });

  it('is asked again later when it does not answer, and the build stays recorded', async () => {
    const options: Parameters<typeof setup>[0] = {
      github: new Error('503'),
    };
    const t = setup(options);
    await t.report();
    expect(t.deploy.triggerDeployWithImage).not.toHaveBeenCalled();
    expect(t.rows[0]).toMatchObject({
      status: 'PENDING',
      externalRunId: '200',
      commitSha: COMMIT,
    });

    delete options.github;
    options.run = { status: 'completed', conclusion: 'success' };
    await t.watcher.reconcileAll();
    expect(t.deploy.triggerDeployWithImage).toHaveBeenCalledTimes(1);
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0]).toMatchObject({ status: 'COMPLETED', event: 'push' });
  });
});
