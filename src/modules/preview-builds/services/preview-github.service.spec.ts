jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { GithubUnansweredError } from '../../applications/utils/reported-runs';
import { FakeGithub } from '../testing/fake-github';
import { PreviewGithubService } from './preview-github.service';

const COMMIT = 'a'.repeat(40);
const REPOSITORY = {
  userId: 'u',
  owner: 'acme',
  repositoryName: 'shop',
  repositoryFullName: 'acme/shop',
};
const repositoryNow = (over: object) => ({
  id: 42,
  name: 'shop',
  full_name: 'acme/shop',
  owner: { login: 'acme' },
  default_branch: 'main',
  ...over,
});
const refusal = (status: number) => Object.assign(new Error('x'), { status });

function harness() {
  const github = {
    repos: {
      get: jest.fn(async () => ({ data: repositoryNow({}) })),
    },
    pulls: { get: jest.fn() },
    git: { getRef: jest.fn() },
    actions: {
      createWorkflowDispatch: jest.fn(),
      getWorkflowRun: jest.fn(),
      listWorkflowRuns: jest.fn(),
    },
  };
  const service = new PreviewGithubService({
    getOctokit: async () => github,
  } as never);
  return { service, github };
}

describe('what GitHub is asked for a preview build', () => {
  it.each([
    ['of the repository itself', { id: 1 }, false],
    ['of another one', { id: 2 }, true],
    ['of one that is gone', null, true],
  ])('tells a pull request %s', async (_, repo, fork) => {
    const { service, github } = harness();
    github.pulls.get.mockResolvedValue({
      data: {
        number: 7,
        state: 'open',
        created_at: '2026-01-02T03:04:05Z',
        head: { sha: COMMIT, ref: 'feature/x', repo },
        base: { repo: { id: 1 } },
      },
    });
    expect(await service.pullRequest(REPOSITORY, 7)).toEqual({
      number: 7,
      open: true,
      headSha: COMMIT,
      headBranch: 'feature/x',
      fork,
      headRepositoryId: repo && String(repo.id),
      openedAt: new Date('2026-01-02T03:04:05Z'),
      closedAt: null,
    });
  });

  it('tells when one was closed, merged or not', async () => {
    const { service, github } = harness();
    github.pulls.get.mockResolvedValue({
      data: {
        number: 7,
        state: 'closed',
        created_at: '2026-01-02T03:04:05Z',
        closed_at: '2026-01-03T03:04:05Z',
        merged_at: '2026-01-03T03:04:05Z',
        head: { sha: COMMIT, ref: 'feature/x', repo: { id: 1 } },
        base: { repo: { id: 1 } },
      },
    });
    expect(await service.pullRequest(REPOSITORY, 7)).toMatchObject({
      open: false,
      closedAt: new Date('2026-01-03T03:04:05Z'),
    });
  });

  it('starts the file of the default branch, with the build as data', async () => {
    const { service, github } = harness();
    const workflow = { file: 'preview-flui-shop.yml', branch: 'main' };
    const build = { id: 'b1', commitSha: COMMIT, pullRequest: 7 };
    expect(await service.start(REPOSITORY, workflow, build)).toBe(true);
    expect(github.actions.createWorkflowDispatch).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'shop',
      workflow_id: 'preview-flui-shop.yml',
      ref: 'main',
      inputs: { commit: COMMIT, pull_request: '7', request: 'b1' },
    });
    github.actions.createWorkflowDispatch.mockRejectedValueOnce(refusal(404));
    expect(await service.start(REPOSITORY, workflow, build)).toBe(false);
  });

  it('tells what is not there from no answer', async () => {
    const { service, github } = harness();
    github.git.getRef.mockRejectedValue(refusal(404));
    expect(await service.branchHead(REPOSITORY, 'x')).toBeNull();
    github.repos.get.mockRejectedValue(refusal(404));
    await expect(service.branchHead(REPOSITORY, 'x')).rejects.toBeInstanceOf(
      GithubUnansweredError,
    );
    github.git.getRef.mockRejectedValue(refusal(500));
    await expect(service.branchHead(REPOSITORY, 'x')).rejects.toBeInstanceOf(
      GithubUnansweredError,
    );
  });

  it('finds the run of a build by its title, among those started on request', async () => {
    const { service, github } = harness();
    const run = (id: number, display_title: string) => ({
      id,
      display_title,
      html_url: 'x',
      event: 'workflow_dispatch',
      head_branch: 'main',
      head_sha: COMMIT,
      status: 'completed',
      conclusion: 'success',
      repository: { id: 1 },
      head_repository: { id: 1 },
    });
    github.actions.listWorkflowRuns.mockResolvedValue({
      data: {
        workflow_runs: [run(1, 'Flui preview b10'), run(2, 'Flui preview b1')],
      },
    });
    const found = await service.runsFor(REPOSITORY, 'f.yml', { id: 'b1' });
    expect(found.map((r) => r.id)).toEqual(['2']);
    expect(github.actions.listWorkflowRuns).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'workflow_dispatch' }),
    );
  });
});

describe('the pull requests of a repository', () => {
  const at = (github: FakeGithub) =>
    new PreviewGithubService({
      getOctokit: async () => github.octokit(),
    } as never);
  const place = { ...REPOSITORY, githubId: '42' };

  it('are all those open, over as many pages as there are', async () => {
    const github = new FakeGithub(42, 'acme/shop');
    for (let n = 1; n <= 130; n++) github.open(n, ['a']);
    github.close(5);
    const found = await at(github).openPullRequests(place);
    expect(found).toHaveLength(129);
    expect(found.map((f) => f.number)).not.toContain(5);
    expect(github.asked).toEqual(['repos.get', 'pulls.list', 'pulls.list']);
  });

  it('change the files GitHub lists, the old name of one too, and unknown ones past its limit', async () => {
    const github = new FakeGithub(42, 'acme/shop');
    github.open(1, ['api/a.ts', 'web/b.ts']);
    expect(await at(github).changedFiles(place, 1)).toEqual([
      'api/a.ts',
      'web/b.ts',
    ]);
    const kit = github.octokit();
    kit.pulls.listFiles = (async () => ({
      data: [
        {
          filename: 'web/a.ts',
          previous_filename: 'api/a.ts',
          status: 'renamed',
        },
      ],
    })) as never;
    const renamed = new PreviewGithubService({
      getOctokit: async () => kit,
    } as never);
    expect(await renamed.changedFiles(place, 1)).toEqual([
      'web/a.ts',
      'api/a.ts',
    ]);
    github.pulls.get(1).files = Array.from({ length: 3000 }, (_, i) => `f${i}`);
    expect(await at(github).changedFiles(place, 1)).toBeNull();
  });

  it('are not known when GitHub does not answer, or the name is of another repository', async () => {
    const github = new FakeGithub(42, 'acme/shop').open(1, ['a']);
    await expect(
      at(github).openPullRequests({ ...place, githubId: '41' }),
    ).rejects.toMatchObject({ status: 409 });
    github.down = true;
    for (const asked of [
      at(github).openPullRequests(place),
      at(github).changedFiles(place, 1),
      at(github).pullRequest(place, 1),
    ]) {
      await expect(asked).rejects.toBeInstanceOf(GithubUnansweredError);
    }
  });
});

describe('whose commit it is', () => {
  const MAIN = '1'.repeat(40);
  const OLD = '2'.repeat(40);
  const FEATURE = '3'.repeat(40);
  const FORK = '9'.repeat(40);
  const LOOKALIKE = 'abcdef1';
  /** As GitHub does: it finds any commit of the forks, and compares whatever it is given. */
  const repository = () => {
    const branches: Record<string, string> = {
      main: MAIN,
      'feature/x': FEATURE,
      release: MAIN,
      [LOOKALIKE]: FEATURE,
    };
    const parents: Record<string, string[]> = {
      [MAIN]: [OLD],
      [FEATURE]: [OLD],
    };
    const commits = [MAIN, OLD, FEATURE, FORK];
    const elsewhere: Record<string, string> = {
      'refs/pull/9/head': FORK,
      'pull/9/head': FORK,
      'v1.0': FORK,
      // A tag by the name of a branch, which GitHub may take first.
      release: FORK,
    };
    const anything = (name: string) =>
      commits.find((sha) => name.length >= 7 && sha.startsWith(name)) ??
      elsewhere[name.replace(/^refs\/tags\//, '')] ??
      branches[name.replace(/^(refs\/)?heads\//, '')];
    const found = (name: string) => {
      const sha = anything(name);
      if (!sha) throw refusal(422);
      return sha;
    };
    const github = {
      repos: {
        get: async () => ({ data: repositoryNow({}) }),
        getCommit: async ({ ref }: { ref: string }) => ({
          data: { sha: found(ref) },
        }),
        listBranchesForHeadCommit: async (q: { commit_sha: string }) => ({
          data: Object.keys(branches)
            .filter((name) => branches[name] === q.commit_sha)
            .map((name) => ({ name })),
        }),
        compareCommitsWithBasehead: async (q: { basehead: string }) => {
          const [base, head] = q.basehead.split('...').map(found);
          const status =
            base === head
              ? 'identical'
              : parents[base]?.includes(head)
                ? 'behind'
                : 'diverged';
          return { data: { status } };
        },
      },
      git: {
        getRef: async ({ ref }: { ref: string }) => {
          const sha = branches[ref.replace(/^heads\//, '')];
          if (!sha) throw refusal(404);
          return {
            data: { ref: `refs/${ref}`, object: { sha, type: 'commit' } },
          };
        },
      },
    };
    const service = new PreviewGithubService({
      getOctokit: async () => github,
    } as never);
    return (ref: string, branch = 'main') =>
      service.ownCommit(REPOSITORY, ref, branch);
  };

  it.each([
    'main',
    'feature/x',
    FORK,
    FORK.slice(0, 7),
    'refs/pull/9/head',
    'pull/9/head',
    'refs/heads/main',
    'heads/main',
    'v1.0',
    'refs/tags/v1.0',
    'release',
    LOOKALIKE,
    MAIN,
    'gone',
  ])(
    'is not this repository’s when it is of a fork, whatever branch is named: %s',
    async (branch) => {
      const own = repository();
      expect(await own(FORK, branch)).toBeNull();
      expect(await own(FORK.slice(0, 9), branch)).toBeNull();
    },
  );

  it.each([
    'refs/pull/9/head',
    'refs/heads/main',
    'heads/main',
    MAIN,
    MAIN.slice(0, 7),
    'v1.0',
    'gone',
  ])('is on no branch when %s is named for one', async (branch) => {
    expect(await repository()(OLD, branch)).toBeNull();
  });

  it('is when a branch has it, or ends with it', async () => {
    const own = repository();
    expect(await own(MAIN)).toBe(MAIN);
    expect(await own(OLD.slice(0, 7))).toBe(OLD);
    expect(await own(OLD, 'feature/x')).toBe(OLD);
    expect(await own(FEATURE)).toBe(FEATURE);
    expect(await own(OLD, LOOKALIKE)).toBe(OLD);
  });

  it('is never what a branch by the name of a commit ends with', async () => {
    expect(await repository()(LOOKALIKE)).toBeNull();
  });
});

describe('which repository it is', () => {
  const set = (now: object) => {
    const { service, github } = harness();
    github.repos.get.mockResolvedValue({ data: repositoryNow(now) });
    const start = () =>
      service.start(
        { ...REPOSITORY, githubId: '42' },
        { file: 'f.yml', branch: 'main' },
        { id: 'b1', commitSha: COMMIT, pullRequest: null },
      );
    return { start, dispatch: github.actions.createWorkflowDispatch, service };
  };

  it('follows the same one under a new name', async () => {
    const { start, dispatch } = set({ name: 'store', full_name: 'acme/store' });
    expect(await start()).toBe(true);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'acme', repo: 'store' }),
    );
  });

  it.each([
    ['another one took its name', { id: 77 }],
    [
      'it was moved to another account',
      { owner: { login: 'other' }, full_name: 'other/shop' },
    ],
  ])('starts nothing when %s', async (_, now) => {
    const { start, dispatch } = set(now);
    await expect(start()).rejects.toMatchObject({
      response: { code: 'PREVIEW_REPOSITORY_CHANGED' },
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('says who it is before previews are set up', async () => {
    const { service } = set({ name: 'store', full_name: 'acme/store' });
    expect(await service.identify(REPOSITORY)).toEqual({
      id: '42',
      owner: 'acme',
      name: 'store',
      fullName: 'acme/store',
      defaultBranch: 'main',
    });
  });
});

describe('the pull requests Flui opened itself', () => {
  const HEAD = 'abcdef1' + '0'.repeat(33);
  const pull = (number: number, ref: string, repo = 1) => ({
    number,
    state: 'open',
    created_at: '2026-01-02T03:04:05Z',
    head: { sha: HEAD, ref, repo: { id: repo } },
    base: { repo: { id: 1 } },
  });
  const wired = (over: object = {}) => {
    const { service, github } = harness();
    const update = jest.fn(async () => ({}));
    const deleteRef = jest.fn(async () => ({}));
    Object.assign(github.pulls, {
      list: async () => ({
        data: [
          pull(1, 'flui/remove-preview-workflow-abcdef1'),
          pull(2, 'flui/remove-preview-workflow-abcdef1', 2),
          pull(3, 'flui/preview-workflow-abcdef1'),
          pull(4, 'feature/x'),
        ],
      }),
      listFiles: async () => ({ data: [{ filename: 'a.yml' }] }),
      update,
      ...over,
    });
    Object.assign(github.git, { deleteRef });
    return { service, update, deleteRef };
  };

  it('are told from those of others, forks included, by branch and by what they touch', async () => {
    const { service } = wired();
    const numbers = async (what: 'add' | 'remove', file: string) =>
      (await service.proposals(REPOSITORY, what, (f) => f.includes(file))).map(
        (p) => p.number,
      );
    expect(await numbers('remove', 'a.yml')).toEqual([1]);
    expect(await numbers('add', 'a.yml')).toEqual([3]);
    expect(await numbers('remove', 'b.yml')).toEqual([]);
  });

  it('are closed with their branch, which stays when somebody added to it', async () => {
    const { service, update, deleteRef } = wired();
    const [ours] = await service.proposals(REPOSITORY, 'remove', () => true);
    await service.withdraw(REPOSITORY, ours);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ pull_number: 1, state: 'closed' }),
    );
    expect(deleteRef).toHaveBeenCalledTimes(1);
    await service.withdraw(REPOSITORY, { ...ours, headSha: '9'.repeat(40) });
    expect(update).toHaveBeenCalledTimes(2);
    expect(deleteRef).toHaveBeenCalledTimes(1);
  });
});
