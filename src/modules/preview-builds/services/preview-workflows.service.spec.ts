jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));
jest.mock('@kubernetes/client-node', () => ({}));

import { ConfigService } from '@nestjs/config';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { PreviewWorkflowEntity } from '../entities/preview-workflow.entity';
import type { PreviewWorkflowRemovalService } from './preview-workflow-removal.service';
import { wirePreviewWorkflows } from '../testing/wire-preview-builds';

const APP = '3f6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b31';
const STACK = '11111111-1111-4111-8111-111111111111';
const OTHER_STACK = '22222222-2222-4222-8222-222222222222';

function harness({ host = null }: { host?: string | null } = {}) {
  const app = {
    id: APP,
    name: 'Shop',
    slug: 'shop',
    stackId: STACK as string | null,
    userId: 'u',
    sourceConfig: {
      type: 'git_build',
      repositoryId: 'r1',
      branch: 'release',
    } as Record<string, unknown>,
    env: [{ name: 'DB_PASSWORD', value: 'app-secret-value', secret: true }],
  };
  const steps: string[] = [];
  const secrets = new Map<string, string>();
  const row: { current: PreviewWorkflowEntity | null } = { current: null };
  const workflows = {
    findOne: async () => row.current,
    save: async (entity: PreviewWorkflowEntity) => {
      steps.push('record');
      row.current = entity;
    },
    update: async (_: unknown, set: Partial<PreviewWorkflowEntity>) => {
      Object.assign(row.current, set);
    },
    delete: async () => {
      steps.push('forget');
      row.current = null;
    },
    createQueryBuilder: () => {
      const q = {
        addSelect: () => q,
        where: () => q,
        getOne: async () => row.current,
      };
      return q;
    },
  };
  const manifest: { current: Record<string, unknown> | null } = {
    current: {
      build: { args: { NODE_ENV: 'production' } },
      deploy: { env: { API_KEY: 'declared-for-running-only' } },
    },
  };
  const paths = { dockerfile: 'Dockerfile', context: '.' };
  const commit = jest.fn(async (...args: unknown[]) => {
    steps.push('commit');
    const { delivery } = args[5] as { delivery: string };
    return {
      workflowUrl: 'https://github.test/file',
      ...(delivery === 'pull-request'
        ? { pullRequestUrl: 'https://github.test/pull/3' }
        : {}),
    };
  });
  const issued = jest.fn(async () => ({ username: 'pu', password: 'pp' }));
  const images: { imageRef: string }[] = [];
  const github = {
    identity: {
      id: '42',
      owner: 'Acme',
      name: 'shop',
      fullName: 'Acme/shop',
      defaultBranch: 'main',
    },
    connected: true,
    file: true,
    closes: true,
    /** The branches that have the files, when it is not all of them. */
    on: null as string[] | null,
    proposals: { add: [], remove: [] } as Record<
      'add' | 'remove',
      Array<{ number: number; files: string[]; base?: string }>
    >,
  };
  const service = wirePreviewWorkflows(
    workflows as never,
    { find: async () => images } as never,
    {
      findById: async () => app,
      findEvenDeleted: async () => app,
      withRepositorySecrets: async (_: string, work: () => Promise<unknown>) =>
        work(),
    } as never,
    {
      findOwnedById: async () =>
        github.connected && {
          repositoryFullName: 'Acme/shop',
          owner: 'Acme',
          repositoryName: 'shop',
          userId: 'u',
        },
    } as never,
    {
      readManifestAtCommit: async () => manifest.current,
      resolveBuildPaths: () => paths,
    } as never,
    { isBackendPollingOnly: () => false } as never,
    {
      currentHost: async () => host,
      issuePreviewCredential: issued,
      revokePreviewCredential: async () => steps.push('revoke'),
    } as never,
    {
      identify: async () => github.identity,
      hasFile: async (_: unknown, __: string, branch: string) =>
        github.file && (github.on?.includes(branch) ?? true),
      branchHead: async (_: unknown, branch: string) =>
        (github.on?.includes(branch) ?? true) ? 'sha' : null,
      proposals: async (
        _: unknown,
        what: 'add' | 'remove',
        touches: (files: string[], base?: string) => boolean,
      ) =>
        github.proposals[what].filter(({ files, base = 'main' }) =>
          touches(files, base),
        ),
      withdraw: async (_: unknown, { number }: { number: number }) => {
        steps.push(`close #${number}`);
        return github.closes;
      },
      forgetSecret: async (_: unknown, name: string) =>
        steps.push(`delete ${name}`),
    } as never,
    {
      commitWorkflowOnly: commit,
      saveRepoSecret: async (
        _u: string,
        _o: string,
        _r: string,
        name: string,
        value: string,
      ) => {
        steps.push(`secret ${name}`);
        secrets.set(name, value);
      },
    } as never,
    new EncryptionService({
      get: (name: string) =>
        name === 'ENCRYPTION_KEY' ? 'ab'.repeat(32) : undefined,
    } as unknown as ConfigService),
    { get: () => 'https://api.example.test' } as never,
  );
  return {
    service,
    app,
    steps,
    secrets,
    row,
    manifest,
    commit,
    issued,
    github,
    images,
    paths,
    removal: (service as unknown as { removal: PreviewWorkflowRemovalService })
      .removal,
  };
}

describe('setting previews up', () => {
  it('shows what it would write, and writes nothing', async () => {
    const { service, steps, row } = harness();
    const plan = await service.plan(APP);
    expect(plan).toMatchObject({
      repository: 'Acme/shop',
      branch: 'main',
      path: '.github/workflows/preview-flui-shop.yml',
      secrets: ['FLUI_PREVIEW_KEY_SHOP'],
    });
    expect(plan.workflowYaml).toContain(
      'ghcr.io/acme/shop-flui-previews-3f6d1a2b8c4e4f7a9b1d2e5c7a9f0b31"',
    );
    expect(plan.workflowYaml).toContain("github.repository_id == '42'");
    expect(steps).toEqual([]);
    expect(row.current).toBeNull();
  });

  it('puts the secrets first, then the file on the default branch, in a commit that starts nothing', async () => {
    const { service, steps, commit, row, secrets } = harness();
    await service.install(APP);
    expect(steps).toEqual(['secret FLUI_PREVIEW_KEY_SHOP', 'commit', 'record']);
    const [, , , branch, , options] = commit.mock.calls[0] as unknown[];
    expect(branch).toBe('main');
    expect(options).toMatchObject({
      workflowFileName: 'preview-flui-shop.yml',
      delivery: 'push',
      message: expect.stringContaining('[skip ci]'),
    });
    expect(options).not.toHaveProperty('cleanupLegacyForAppId');
    const key = secrets.get('FLUI_PREVIEW_KEY_SHOP');
    expect(row.current).toMatchObject({ automatic: false, stackId: STACK });
    expect(row.current.keySealed).not.toContain(key);
    expect(await service.keyOf(APP)).toEqual({ key, stackId: STACK });
  });

  it('proposes it when asked, in words that say what it is', async () => {
    const { service, commit } = harness();
    expect(await service.install(APP, { delivery: 'pull-request' })).toEqual({
      workflowUrl: 'https://github.test/file',
      pullRequestUrl: 'https://github.test/pull/3',
    });
    const options = commit.mock.calls[0][5] as Record<string, unknown>;
    expect(options.message).not.toContain('[skip ci]');
    expect(options.proposal).toMatchObject({
      title: 'Add the Flui preview workflow',
    });
  });

  it('uses a login of its own on the registry of Flui', async () => {
    const { service, secrets, issued, row } = harness({
      host: 'registry.example.test',
    });
    await service.install(APP);
    expect(issued).toHaveBeenCalledWith(APP);
    expect([...secrets.keys()]).toEqual([
      'FLUI_PREVIEW_KEY_SHOP',
      'FLUI_PREVIEW_USER_SHOP',
      'FLUI_PREVIEW_TOKEN_SHOP',
    ]);
    expect(row.current.imageName).toBe(
      `registry.example.test/apps/${APP}-previews`,
    );
  });

  it('writes no value of the application, only the arguments declared for its build', async () => {
    const { service } = harness();
    const { workflowYaml } = await service.plan(APP);
    expect(workflowYaml).toContain('NODE_ENV=production');
    expect(workflowYaml).not.toMatch(/app-secret-value|DB_PASSWORD/);
    expect(workflowYaml).not.toMatch(/API_KEY|declared-for-running-only/);
  });

  it.each([
    ['another line', 'x\n      - run: evil'],
    ['another line for some', 'x\u0085evil: x'],
    ['another line for others', 'x\u2028evil: x'],
    ['something for GitHub to fill in', '${{ secrets.ANY }}'],
  ])('refuses %s, wherever it comes from', async (_, value) => {
    const { service, manifest, paths, app } = harness();
    const plan = () => service.plan(APP);
    manifest.current = { build: { args: { A: value } } };
    await expect(plan()).rejects.toMatchObject({ status: 400 });
    manifest.current = {};
    for (const field of ['dockerfile', 'context'] as const) {
      const good = paths[field];
      paths[field] = value;
      await expect(plan()).rejects.toMatchObject({ status: 400 });
      paths[field] = good;
    }
    app.sourceConfig.subPath = value;
    await expect(plan()).rejects.toMatchObject({ status: 400 });
    app.sourceConfig.subPath = undefined;
    await expect(plan()).resolves.toBeDefined();
  });

  it('keeps the key when set up again, and makes a new one for another stack', async () => {
    const { service, secrets, app } = harness();
    await service.install(APP);
    const first = secrets.get('FLUI_PREVIEW_KEY_SHOP');
    await service.install(APP, { automatic: true });
    expect(secrets.get('FLUI_PREVIEW_KEY_SHOP')).toBe(first);

    app.stackId = OTHER_STACK;
    expect(await service.keyOf(APP)).toBeNull();
    await expect(service.subject(APP)).rejects.toMatchObject({
      response: { code: 'PREVIEW_WORKFLOW_MISSING' },
    });
    await service.install(APP);
    expect(secrets.get('FLUI_PREVIEW_KEY_SHOP')).not.toBe(first);
    expect((await service.keyOf(APP)).stackId).toBe(OTHER_STACK);
  });
});

describe('an application that cannot have previews', () => {
  it.each([
    ['in no stack', { stackId: null }],
    ['from an image', { sourceConfig: { type: 'docker_image' } }],
  ])('is one %s', async (_, over) => {
    const { service, app, steps } = harness();
    Object.assign(app, over);
    await expect(service.install(APP)).rejects.toMatchObject({
      response: { code: 'PREVIEW_NOT_BUILT_HERE' },
    });
    expect(steps).toEqual([]);
  });

  it('has none until somebody sets them up', async () => {
    await expect(harness().service.subject(APP)).rejects.toMatchObject({
      response: { code: 'PREVIEW_WORKFLOW_MISSING' },
    });
  });
});

describe('the repository previews were set up in', () => {
  it('is pinned by what GitHub calls it, whatever its name becomes', async () => {
    const { service, github } = harness();
    await service.install(APP);
    expect((await service.subject(APP)).repository.githubId).toBe('42');
    Object.assign(github.identity, { name: 'store', fullName: 'Acme/store' });
    expect((await service.plan(APP)).repository).toBe('Acme/store');
  });

  it.each([
    ['another one took its name', { id: '77' }],
    ['it was moved', { owner: 'Other', fullName: 'Other/shop' }],
  ])('is never replaced by itself when %s', async (_, now) => {
    const { service, github, steps } = harness();
    await service.install(APP);
    steps.length = 0;
    Object.assign(github.identity, now);
    for (const ask of [() => service.plan(APP), () => service.install(APP)]) {
      await expect(ask()).rejects.toMatchObject({
        response: { code: 'PREVIEW_REPOSITORY_CHANGED' },
      });
    }
    expect(steps).toEqual([]);
  });
});

describe('taking previews away', () => {
  const NAMES = [
    'FLUI_PREVIEW_KEY_SHOP',
    'FLUI_PREVIEW_USER_SHOP',
    'FLUI_PREVIEW_TOKEN_SHOP',
  ];
  const installed = async (options = {}) => {
    const h = harness({ host: 'registry.example.test', ...options });
    await h.service.install(APP);
    h.steps.length = 0;
    h.commit.mockClear();
    return h;
  };

  it('removes the file, then its secrets, and nothing else', async () => {
    const { service, steps, commit, row } = await installed();
    expect(await service.remove(APP)).toEqual({ removed: true, left: null });
    expect(steps).toEqual([
      'commit',
      ...NAMES.map((n) => `delete ${n}`),
      'revoke',
      'forget',
    ]);
    const [, owner, repo, branch, yaml, options] = commit.mock
      .calls[0] as unknown[];
    expect([owner, repo, branch, yaml]).toEqual(['Acme', 'shop', 'main', null]);
    expect(options).toMatchObject({
      workflowFileName: 'preview-flui-shop.yml',
      message: expect.stringContaining('[skip ci]'),
    });
    expect(row.current).toBeNull();
    expect(await service.keyOf(APP)).toBeNull();
    await expect(service.subject(APP)).rejects.toMatchObject({
      response: { code: 'PREVIEW_WORKFLOW_MISSING' },
    });
    expect(await service.remove(APP)).toEqual({ removed: true, left: null });
  });

  it('only proposes when asked to, and ends once that is merged', async () => {
    const { service, steps, github, row } = await installed();
    expect(await service.remove(APP, { delivery: 'pull-request' })).toEqual({
      removed: false,
      pullRequestUrl: 'https://github.test/pull/3',
      left: null,
    });
    expect(steps).toEqual(['commit']);
    expect(row.current).not.toBeNull();

    github.file = false;
    const { removed } = await service.remove(APP, { delivery: 'pull-request' });
    expect(removed).toBe(true);
    expect(steps.slice(1)).toEqual([
      ...NAMES.map((n) => `delete ${n}`),
      'revoke',
      'forget',
    ]);
  });

  it('works for an application that is in no stack any more', async () => {
    const { service, app } = await installed();
    app.stackId = null;
    expect((await service.remove(APP)).removed).toBe(true);
  });

  it.each([
    ['is another one now', { identity: { id: '77', owner: 'Acme' } }],
    ['is somewhere else', { identity: { id: '42', owner: 'Other' } }],
    ['is not connected', { connected: false }],
  ])(
    'touches nothing in a repository that %s, and says what may be left',
    async (_, now) => {
      const { service, steps, github, images } = await installed();
      images.push(
        { imageRef: 'ghcr.io/acme/p:1' },
        { imageRef: 'ghcr.io/acme/p:2' },
      );
      Object.assign(github, now);
      expect(await service.remove(APP)).toEqual({
        removed: true,
        left: {
          repository: 'Acme/shop',
          branch: 'main',
          path: '.github/workflows/preview-flui-shop.yml',
          forksPath: null,
          secrets: NAMES,
          packages: ['ghcr.io/acme/p'],
        },
      });
      expect(steps).toEqual(['revoke', 'forget']);
    },
  );

  const MAIN = '.github/workflows/preview-flui-shop.yml';

  it('looks on the default branch of now, whatever it was called before', async () => {
    const { service, github, commit, row } = await installed();
    Object.assign(github, {
      identity: { ...github.identity, defaultBranch: 'trunk' },
      on: ['trunk'],
    });
    await service.remove(APP);
    expect(commit.mock.calls.map((c) => c[3])).toEqual(['trunk']);
    expect(row.current).toBeNull();
  });

  it('cleans the branch they were put on too, when another one is the default now', async () => {
    const { service, github, commit } = await installed();
    github.identity = { ...github.identity, defaultBranch: 'trunk' };
    await service.remove(APP);
    expect(commit.mock.calls.map((c) => c[3])).toEqual(['trunk', 'main']);
  });

  it('proposes nothing twice', async () => {
    const { service, github, commit } = await installed();
    github.proposals.remove = [
      { number: 8, files: ['.github/workflows/preview-flui-other.yml'] },
      { number: 9, files: [MAIN] },
    ];
    expect(
      await service.remove(APP, { delivery: 'pull-request' }),
    ).toMatchObject({
      removed: false,
      pullRequestUrl: 'https://github.com/Acme/shop/pull/9',
    });
    expect(commit).not.toHaveBeenCalled();
  });

  it('proposes on every branch that has them, whatever is open on another', async () => {
    const { service, github, commit } = await installed();
    github.identity = { ...github.identity, defaultBranch: 'trunk' };
    github.proposals.remove = [{ number: 9, files: [MAIN], base: 'trunk' }];
    await service.remove(APP, { delivery: 'pull-request' });
    expect(commit.mock.calls.map((c) => c[3])).toEqual(['main']);
  });

  it('does not take a proposal to remove everything for one about forks', async () => {
    const { service, github, commit } = await installed();
    await service.installForks(APP);
    commit.mockClear();
    github.proposals.remove = [
      {
        number: 9,
        files: [MAIN, '.github/workflows/preview-flui-shop.forks.yml'],
      },
    ];
    await service.removeForks(APP, { delivery: 'pull-request' });
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('closes the proposal to remove them when they are set up again', async () => {
    const { service, github, steps } = await installed();
    github.proposals.remove = [{ number: 9, files: [MAIN] }];
    github.closes = false;
    await service.install(APP);
    expect(steps).toContain('close #9');
  });

  it('closes the proposal to add them that nobody merged', async () => {
    const { service, github, steps } = await installed();
    github.file = false;
    github.proposals.add = [
      { number: 4, files: [MAIN] },
      { number: 5, files: ['.github/workflows/preview-flui-other.yml'] },
    ];
    await service.remove(APP);
    expect(steps[0]).toBe('close #4');
    expect(steps).not.toContain('close #5');
  });

  describe('of an application that left, by Flui itself', () => {
    it('takes nothing from one that is back while it waited for its turn', async () => {
      const { removal, steps, row } = await installed();
      expect(await removal.takeAwayLeft(APP, 'push')).toEqual({
        removed: false,
        left: null,
      });
      expect(await removal.letGo(APP)).toBeNull();
      expect(steps).toEqual([]);
      expect(row.current).not.toBeNull();
    });

    it.each([
      ['is not connected', { connected: false }],
      ['is somewhere else', { identity: { id: '42', owner: 'Other' } }],
    ])('forgets nothing while the repository %s', async (_, now) => {
      const { removal, app, github, steps, row } = await installed();
      app.stackId = null;
      Object.assign(github, now);
      expect(await removal.takeAwayLeft(APP, 'push')).toEqual({
        removed: false,
        left: null,
      });
      expect(steps).toEqual([]);
      expect(row.current).not.toBeNull();
      expect(await removal.letGo(APP)).toMatchObject({ secrets: NAMES });
      expect(row.current).toBeNull();
    });

    it('says in its proposal that nobody has to come back to Flui', async () => {
      const { removal, app, commit, github, row } = await installed();
      app.stackId = OTHER_STACK;
      await removal.takeAwayLeft(APP, 'pull-request');
      const { proposal } = commit.mock.calls[0][5] as {
        proposal: { body: string };
      };
      expect(proposal.body).toContain('Flui also deletes the secrets');
      expect(await removal.takeAwayLeft(APP, 'merged')).toMatchObject({
        removed: false,
      });
      github.file = false;
      expect(await removal.takeAwayLeft(APP, 'merged')).toMatchObject({
        removed: true,
      });
      expect(row.current).toBeNull();
    });

    it('closes its own proposal once it is back, and only that one', async () => {
      const { removal, github, steps } = await installed();
      github.proposals.remove = [
        { number: 8, files: ['.github/workflows/preview-flui-other.yml'] },
        { number: 9, files: [MAIN] },
      ];
      await removal.withdrawRemoval(APP);
      expect(steps).toEqual(['close #9']);
      github.closes = false;
      await expect(removal.withdrawRemoval(APP)).rejects.toThrow('#9');
    });
  });

  it('lists what stays in the repository without touching it', async () => {
    const { service, steps, app } = await installed({ host: null });
    // Deleted, or called something else since.
    app.slug = 'other';
    expect(await service.leftovers(APP)).toEqual({
      repository: 'Acme/shop',
      branch: 'main',
      path: '.github/workflows/preview-flui-shop.yml',
      forksPath: null,
      secrets: ['FLUI_PREVIEW_KEY_SHOP'],
      packages: [],
    });
    expect(steps).toEqual([]);
    expect(await harness().service.leftovers(APP)).toBeNull();
  });
});

describe('pull requests of other repositories', () => {
  const FORKS = 'preview-flui-shop.forks.yml';
  const HOST = 'registry.example.test';
  const installed = async (host: string | null = HOST) => {
    const h = harness({ host });
    await h.service.install(APP);
    return h;
  };
  const last = (h: ReturnType<typeof harness>) => {
    const [, , , , yaml, options] = h.commit.mock.calls.at(-1) as any[];
    return { yaml, options };
  };

  it('get a file of their own, next to the other, and no new secret', async () => {
    const h = await installed();
    const plan = await h.service.planForks(APP);
    expect(plan).toMatchObject({
      path: `.github/workflows/${FORKS}`,
      secrets: ['FLUI_PREVIEW_USER_SHOP', 'FLUI_PREVIEW_TOKEN_SHOP'],
    });
    expect(h.row.current.forks).toBe(false);
    h.steps.length = 0;
    await h.service.installForks(APP);
    expect(h.steps).toEqual(['commit']);
    expect(last(h)).toMatchObject({
      yaml: plan.workflowYaml,
      options: { workflowFileName: FORKS, delivery: 'push' },
    });
    expect(h.row.current.forks).toBe(true);
  });

  it('are kept current with the other, in one commit', async () => {
    const h = await installed();
    await h.service.installForks(APP);
    h.paths.dockerfile = 'web/Dockerfile';
    await h.service.install(APP);
    expect(last(h).options.others[FORKS]).toContain('"web/Dockerfile"');
    expect(h.row.current.forks).toBe(true);
  });

  it('are refused where the images are not in the registry of Flui', async () => {
    const h = await installed(null);
    for (const ask of [h.service.planForks, h.service.installForks]) {
      await expect(ask.call(h.service, APP)).rejects.toMatchObject({
        response: { code: 'PREVIEW_FORK_REGISTRY' },
      });
    }
    expect(h.commit).toHaveBeenCalledTimes(1);
  });

  it('go away alone, and with all the rest', async () => {
    const h = await installed();
    await h.service.installForks(APP);
    await h.service.removeForks(APP);
    expect(last(h)).toMatchObject({
      yaml: null,
      options: { workflowFileName: FORKS },
    });
    expect(h.row.current).toMatchObject({ forks: false });
    const { length } = h.commit.mock.calls;
    expect(await h.service.removeForks(APP)).toEqual({
      removed: true,
      left: null,
    });
    expect(h.commit).toHaveBeenCalledTimes(length);

    await h.service.installForks(APP);
    await h.service.remove(APP);
    expect(last(h).options).toMatchObject({
      workflowFileName: 'preview-flui-shop.yml',
      others: { [FORKS]: null },
    });
    expect(h.row.current).toBeNull();
  });
});
