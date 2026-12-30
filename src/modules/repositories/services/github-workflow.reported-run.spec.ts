jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { GitHubWorkflowService } from './github-workflow.service';

const COMMIT = 'a'.repeat(40);

const RUN = {
  id: 200,
  run_number: 7,
  event: 'push',
  head_branch: 'main',
  head_sha: COMMIT,
  path: '.github/workflows/flui-shop.yml',
  status: 'in_progress',
  conclusion: null,
  html_url: 'https://github.test/run/200',
};

function setup(answer: {
  run?: object;
  runs?: object[];
  error?: object;
  /** What GitHub says of the repository itself. */
  hidden?: object;
}) {
  const reply = async (data: unknown) => {
    if (answer.error) throw answer.error;
    return { data };
  };
  const actions = {
    getWorkflowRun: jest.fn(() => reply(answer.run)),
    listWorkflowRunsForRepo: jest.fn(() =>
      reply({ workflow_runs: answer.runs ?? [] }),
    ),
  };
  const repos = {
    get: jest.fn(async () => {
      if (answer.hidden) throw answer.hidden;
      return { data: {} };
    }),
  };
  const service = new GitHubWorkflowService(
    {} as never,
    { getOctokit: async () => ({ actions, repos }) } as never,
  );
  const find = (runId?: string) =>
    service.findReportedRun('u1', 'acme', 'shop', {
      runId,
      commitSha: COMMIT,
      branch: 'main',
      workflowFileName: 'flui-shop.yml',
    });
  const latest = () =>
    service.getLatestWorkflowRun(
      'u1',
      'acme',
      'shop',
      'main',
      undefined,
      'flui-shop.yml',
    );
  return { find, latest, actions };
}

describe('the run behind a reported build', () => {
  it('is the reported run, with its number and what started it', async () => {
    const { find } = setup({ run: RUN });
    await expect(find('200')).resolves.toMatchObject({
      runId: '200',
      runNumber: 7,
      event: 'push',
      headBranch: 'main',
    });
  });

  it('is found by commit and branch when the workflow does not name it', async () => {
    const shared = { ...RUN, id: 201, path: '.github/workflows/flui.yml' };
    const { find, actions } = setup({ runs: [shared, RUN] });
    await expect(find()).resolves.toMatchObject({ runId: '200' });
    expect(actions.listWorkflowRunsForRepo).toHaveBeenCalledWith(
      expect.objectContaining({ head_sha: COMMIT, branch: 'main' }),
    );
  });

  it.each([
    ['another commit', { head_sha: 'b'.repeat(40) }],
    ['another branch', { head_branch: 'try' }],
    [
      'another application’s workflow',
      { path: '.github/workflows/flui-api.yml' },
    ],
    ['a pull request', { event: 'pull_request' }],
  ])('is nobody’s when it is of %s', async (_what, differs) => {
    const run = { ...RUN, ...differs };
    await expect(setup({ run }).find('200')).resolves.toBeNull();
    await expect(setup({ runs: [run] }).find()).resolves.toBeNull();
  });

  it('is nobody’s when GitHub says it does not exist', async () => {
    const { find } = setup({ error: { status: 404 } });
    await expect(find('200')).resolves.toBeNull();
  });

  it('is unknown when the whole repository cannot be seen: GitHub says 404 for that too', async () => {
    const { find } = setup({
      error: { status: 404 },
      hidden: { status: 404 },
    });
    await expect(find('200')).rejects.toMatchObject({ status: 404 });
  });

  it('is unknown, not absent, when GitHub does not answer', async () => {
    const { find } = setup({ error: Object.assign(new Error('503')) });
    await expect(find('200')).rejects.toThrow('503');
    await expect(find()).rejects.toThrow('503');
  });
});

it('a pull request opened from a fork’s main never stands for the branch', async () => {
  const fork = { ...RUN, id: 300, event: 'pull_request' };
  const { latest } = setup({ runs: [fork, RUN] });
  await expect(latest()).resolves.toMatchObject({ runId: '200' });
});

describe('the workflow that builds an application', () => {
  const reading = (files: Record<string, string>, error?: object) => {
    const getContent = async ({ path }: { path: string }) => {
      if (error) throw error;
      if (!files[path]) throw Object.assign(new Error('gone'), { status: 404 });
      return {
        data: { content: Buffer.from(files[path]).toString('base64') },
      };
    };
    const service = new GitHubWorkflowService(
      {} as never,
      { getOctokit: async () => ({ repos: { getContent } }) } as never,
    );
    return service.readWorkflow('u1', 'acme', 'shop', 'main', {
      appId: 'a1',
      workflowFileName: 'flui-shop.yml',
    });
  };

  it('is its own file, or the shared one when that was made for it', async () => {
    const legacy = '.github/workflows/flui.yml';
    await expect(
      reading({ '.github/workflows/flui-shop.yml': 'own' }),
    ).resolves.toBe('own');
    await expect(reading({ [legacy]: 'FLUI_APP_ID: a1' })).resolves.toContain(
      'a1',
    );
    await expect(reading({ [legacy]: 'FLUI_APP_ID: a2' })).resolves.toBeNull();
  });

  it('is unknown, not absent, when GitHub does not answer', async () => {
    await expect(reading({}, new Error('503'))).rejects.toThrow('503');
  });
});

describe('the build of a release among those of previews', () => {
  const run = (id: number, file: string, more: object = {}) => ({
    ...RUN,
    id,
    path: `.github/workflows/${file}`,
    ...more,
  });
  const PREVIEWS = Array.from({ length: 30 }, (_, i) =>
    run(900 - i, 'preview-flui-shop.yml', { event: 'workflow_dispatch' }),
  );
  const branch = (all: ReturnType<typeof run>[]) => {
    const page = (runs: object[], n: number) => ({
      data: { workflow_runs: runs.slice(0, n) },
    });
    const listWorkflowRunsForRepo = jest.fn(
      async ({ per_page }: { per_page: number }) => page(all, per_page),
    );
    const listWorkflowRuns = jest.fn(
      async (q: { workflow_id: string; per_page: number }) => {
        const own = all.filter((r) => r.path.endsWith(`/${q.workflow_id}`));
        if (!own.length) throw Object.assign(new Error('no'), { status: 404 });
        return page(own, q.per_page);
      },
    );
    const service = new GitHubWorkflowService(
      {} as never,
      {
        getOctokit: async () => ({
          actions: { listWorkflowRunsForRepo, listWorkflowRuns },
        }),
      } as never,
    );
    return {
      listWorkflowRuns,
      latest: async (sha?: string) =>
        (
          await service.getLatestWorkflowRun(
            'u1',
            'acme',
            'shop',
            'main',
            sha,
            'flui-shop.yml',
          )
        )?.runId ?? null,
      reported: async () =>
        (
          await service.findReportedRun('u1', 'acme', 'shop', {
            commitSha: COMMIT,
            branch: 'main',
            workflowFileName: 'flui-shop.yml',
          })
        )?.runId ?? null,
    };
  };

  it.each([
    ['its own workflow', 'flui-shop.yml'],
    ['the shared workflow of before', 'flui.yml'],
  ])('is found behind any number of them, by %s', async (_, file) => {
    const { latest, reported } = branch([...PREVIEWS, run(1, file)]);
    expect(await latest()).toBe('1');
    expect(await latest(COMMIT)).toBe('1');
    expect(await reported()).toBe('1');
  });

  it('is its own, not one of the shared workflow that is more in sight', async () => {
    const all = [
      run(950, 'flui.yml'),
      ...PREVIEWS,
      run(2, 'flui-shop.yml', { event: 'pull_request' }),
      run(1, 'flui-shop.yml'),
    ];
    expect(await branch(all).latest()).toBe('1');
    expect(await branch(all).reported()).toBe('1');
  });

  it('is none when there are only previews', async () => {
    const { latest, reported } = branch(PREVIEWS);
    expect(await latest()).toBeNull();
    expect(await reported()).toBeNull();
  });

  it('is looked for exactly as before where there are no previews', async () => {
    const others = Array.from({ length: 30 }, (_, i) => run(900 - i, 'ci.yml'));
    const { latest, reported, listWorkflowRuns } = branch([
      ...others,
      run(1, 'flui-shop.yml'),
    ]);
    expect(await latest()).toBeNull();
    expect(await reported()).toBeNull();
    expect(listWorkflowRuns).not.toHaveBeenCalled();
  });
});
