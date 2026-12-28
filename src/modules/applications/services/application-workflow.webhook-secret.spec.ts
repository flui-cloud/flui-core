jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { WorkflowGeneratorService } from '../../repositories/services/workflow-generator.service';
import { ApplicationWorkflowService } from './application-workflow.service';

type AppRow = Record<string, unknown> & { webhookToken: string | null };

/** One repository, its secrets, and the workflow each application last committed there. */
function repository(tokens: Record<string, string | null>) {
  const apps: Record<string, AppRow> = {};
  for (const [id, webhookToken] of Object.entries(tokens)) {
    apps[id] = {
      id,
      slug: `shop-${id}`,
      webhookToken,
      sourceConfig: {
        type: 'git_build',
        repositoryId: '11111111-1111-4111-8111-111111111111',
      },
    };
  }
  const secrets: Record<string, string> = {};
  const workflows: Record<string, string> = {};
  const github = {
    saveRepoSecret: async (
      _u: string,
      _o: string,
      _r: string,
      name: string,
      value: string,
    ) => {
      if (name.startsWith('FLUI_WEBHOOK') && !held) outside.push(name);
      secrets[name] = value;
    },
    commitWorkflowOnly: jest.fn(
      async (
        _u: string,
        _o: string,
        _r: string,
        _b: string,
        yaml: string,
        o: { workflowFileName: string; delivery?: string },
      ) => {
        const proposed = o.delivery === 'pull-request';
        if (!proposed) workflows[o.workflowFileName] = yaml;
        return {
          workflowUrl: 'https://github.test/x',
          sha: 'a'.repeat(40),
          ...(proposed ? { pullRequestUrl: 'https://github.test/pull/1' } : {}),
        };
      },
    ),
    getLatestWorkflowRun: async () => ({ runId: '1', url: 'u' }),
  };
  /** Stands for whoever held the repository's secrets just before us. */
  let before: () => void = () => undefined;
  let held = false;
  const outside: string[] = [];
  const service = new ApplicationWorkflowService(
    {
      withRepositorySecrets: async (
        repo: string,
        work: () => Promise<unknown>,
      ) => {
        expect(repo).toBe('acme/shop');
        before();
        held = true;
        try {
          return await work();
        } finally {
          held = false;
        }
      },
      findById: async (id: string) => ({ ...apps[id] }),
      update: async (id: string, patch: object) => {
        if (!held && 'webhookToken' in patch) outside.push('application');
        Object.assign(apps[id], patch);
      },
      updateUnlessDeleting: async (id: string, patch: object) => {
        if (!held) outside.push('application');
        Object.assign(apps[id], patch);
        return true;
      },
    } as never,
    {
      findOwnedById: async () => ({ owner: 'acme', repositoryName: 'shop' }),
    } as never,
    github as never,
    { isAppMode: async () => false } as never,
    new WorkflowGeneratorService(),
    { get: () => undefined } as never,
    {} as never,
    {
      create: (row: object) => row,
      save: async () => ({ id: 'b1' }),
      update: async () => undefined,
      createQueryBuilder: () => {
        const qb: Record<string, unknown> = { getOne: async () => null };
        for (const m of ['where', 'andWhere', 'orderBy']) qb[m] = () => qb;
        return qb;
      },
    } as never,
    { getDecryptedGhcrPat: async () => null } as never,
    { currentPushTarget: async () => null } as never,
  );
  // An application with a token was set up when the repository had one secret for all.
  const shared = Object.values(tokens).filter(Boolean).pop();
  if (shared) secrets.FLUI_WEBHOOK_TOKEN = shared;

  const generate = (id: string, more: object = {}) =>
    service.generateAndCommitWorkflowV3(id, 'u1', {
      branch: 'main',
      force: true,
      ...more,
    });
  /** What this application's workflow would send at the end of its next build. */
  const sends = (id: string) => {
    const yaml = workflows[`flui-shop-${id}.yml`];
    const name = yaml
      ? /FLUI_WEBHOOK_TOKEN: \$\{\{ secrets\.(\w+) \}\}/.exec(yaml)![1]
      : 'FLUI_WEBHOOK_TOKEN';
    return secrets[name];
  };
  const afterSomebodyElse = (change: () => void) => {
    before = change;
  };
  return { apps, secrets, github, generate, sends, outside, afterSomebodyElse };
}

// GitHub needs a few seconds to list a run it was just given.
beforeEach(() => {
  jest.spyOn(global, 'setTimeout').mockImplementation(((run: () => void) => {
    run();
    return 0;
  }) as never);
});
afterEach(() => jest.restoreAllMocks());

describe('the token a build reports back with', () => {
  it('still answers for the first application after a second one joins the repository', async () => {
    const repo = repository({ api: null, web: null });
    await repo.generate('api');
    await repo.generate('web');
    expect(repo.sends('api')).toBe(repo.apps.api.webhookToken);
    expect(repo.sends('web')).toBe(repo.apps.web.webhookToken);
    expect(repo.apps.api.webhookToken).not.toBe(repo.apps.web.webhookToken);
  });

  it('leaves the shared one alone, for the workflows that still read it', async () => {
    const repo = repository({ api: 'shared-token', web: null });
    await repo.generate('web');
    expect(repo.secrets.FLUI_WEBHOOK_TOKEN).toBe('shared-token');
    expect(repo.sends('api')).toBe(repo.apps.api.webhookToken);
  });

  it('stays the same when the workflow is generated again', async () => {
    const repo = repository({ api: null });
    await repo.generate('api');
    const first = repo.apps.api.webhookToken;
    await repo.generate('api');
    expect(repo.apps.api.webhookToken).toBe(first);
    expect(repo.sends('api')).toBe(first);
  });

  it('keeps answering for the workflow in use when the commit does not land', async () => {
    const repo = repository({ api: 'shared-token' });
    repo.github.commitWorkflowOnly.mockRejectedValueOnce(new Error('no'));
    await expect(repo.generate('api')).rejects.toThrow('no');
    expect(repo.apps.api.webhookToken).toBe('shared-token');
    expect(repo.sends('api')).toBe('shared-token');
  });

  it('is written and stored while nobody else writes to the repository', async () => {
    const repo = repository({ api: null });
    await repo.generate('api');
    expect(repo.outside).toEqual([]);
  });

  it('is not written, nor anything else, for an application being deleted', async () => {
    const repo = repository({ api: null });
    repo.apps.api.status = 'deleting';
    await expect(repo.generate('api')).rejects.toMatchObject({
      response: { code: 'APP_BEING_DELETED' },
    });
    expect(repo.secrets).toEqual({});
    expect(repo.github.commitWorkflowOnly).not.toHaveBeenCalled();
  });

  it('is the one a repair has just left, not the one read before waiting for it', async () => {
    const repo = repository({ api: 'shared-token' });
    repo.afterSomebodyElse(() => {
      repo.secrets.FLUI_WEBHOOK_TOKEN = 'repaired';
      repo.apps.api.webhookToken = 'repaired';
    });
    await repo.generate('api', { delivery: 'pull-request' });
    expect(repo.apps.api.webhookToken).toBe('repaired');
    expect(repo.secrets.FLUI_WEBHOOK_TOKEN_SHOP_API).toBe('repaired');
  });

  it('answers for both files while a pull request waits to be merged', async () => {
    const repo = repository({ api: 'shared-token' });
    await repo.generate('api', { delivery: 'pull-request' });
    expect(repo.sends('api')).toBe(repo.apps.api.webhookToken);
    expect(repo.secrets.FLUI_WEBHOOK_TOKEN_SHOP_API).toBe(
      repo.apps.api.webhookToken,
    );
  });
});
