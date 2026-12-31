// The service's import graph reaches @octokit/rest, which ships ESM only; the
// suite drives a stub client, so the real one is never constructed.
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { GitHubWorkflowService } from './github-workflow.service';

/**
 * Which branch the workflow commit lands on is a consent question, not a
 * technical one. A stranger clicking a button on a public demo has agreed to try
 * Flui; they have not agreed to let it write to their default branch.
 */
describe('GitHubWorkflowService delivery', () => {
  const build = (treeSha = 'new-tree') => {
    const calls: string[] = [];
    const written: string[] = [];
    const trees: object[][] = [];
    const octokit = {
      git: {
        getRef: async () => ({ data: { object: { sha: 'base-sha' } } }),
        getCommit: async () => ({ data: { tree: { sha: 'tree-sha' } } }),
        createTree: async ({ tree }: { tree: object[] }) => {
          trees.push(tree);
          return { data: { sha: treeSha } };
        },
        createCommit: async ({ message }: { message: string }) => {
          written.push(message);
          return { data: { sha: 'abcdef1234567890' } };
        },
        createRef: async ({ ref }: { ref: string }) => {
          calls.push(`createRef ${ref}`);
          return { data: {} };
        },
        updateRef: async ({ ref }: { ref: string }) => {
          calls.push(`updateRef ${ref}`);
          return { data: {} };
        },
      },
      pulls: {
        create: async ({
          base,
          head,
          title,
        }: Record<'base' | 'head' | 'title', string>) => {
          written.push(title);
          calls.push(`pr ${head} -> ${base}`);
          return {
            data: { number: 7, html_url: 'https://github.com/o/r/pull/7' },
          };
        },
      },
      repos: {
        getContent: async () => {
          throw new Error('not found');
        },
      },
    };

    const service = new GitHubWorkflowService(
      {} as never,
      {
        assertCapability: async () => undefined,
        getOctokit: async () => octokit,
      } as never,
    );
    return { service, calls, written, trees };
  };

  it('pushes to the branch by default, as an owner connecting their own repo expects', async () => {
    const { service, calls } = build();
    const result = await service.commitWorkflowFiles(
      'u1',
      'o',
      'r',
      'main',
      'on: push',
    );

    expect(calls).toEqual(['updateRef heads/main']);
    expect(result.pullRequestUrl).toBeUndefined();
  });

  it.each(['push', 'pull-request'] as const)(
    'writes nothing by %s when only a change is wanted and there is none',
    async (delivery) => {
      const { service, calls, written } = build('tree-sha');
      const again = (onlyIfChanged?: boolean) =>
        service.commitWorkflowOnly('u1', 'o', 'r', 'main', 'on: push', {
          workflowFileName: 'preview.yml',
          delivery,
          onlyIfChanged,
        });
      expect(await again(true)).toEqual({
        workflowUrl:
          'https://github.com/o/r/blob/main/.github/workflows/preview.yml',
        sha: 'base-sha',
      });
      expect([calls, written]).toEqual([[], []]);
      await again();
      expect(calls).not.toEqual([]);
    },
  );

  it('never touches the branch when asked to propose instead', async () => {
    const { service, calls } = build();
    const result = await service.commitWorkflowFiles(
      'u1',
      'o',
      'r',
      'main',
      'on: push',
      undefined,
      'pull-request',
    );

    expect(calls.some((c) => c.startsWith('updateRef'))).toBe(false);
    expect(calls[0]).toContain('createRef refs/heads/flui/deploy-workflow-');
    expect(calls[1]).toBe('pr flui/deploy-workflow-abcdef1 -> main');
    expect(result.pullRequestUrl).toBe('https://github.com/o/r/pull/7');
  });

  it('leaves no branch behind when the pull request cannot be opened', async () => {
    const { service, calls } = build();
    const { getOctokit } = (
      service as unknown as {
        tokenResolver: { getOctokit(): Promise<Record<string, object>> };
      }
    ).tokenResolver;
    const octokit = await getOctokit();
    Object.assign(octokit.pulls, {
      create: async () => {
        throw new Error('refused');
      },
    });
    Object.assign(octokit.git, {
      deleteRef: async ({ ref }: { ref: string }) =>
        calls.push(`deleteRef ${ref}`),
    });
    await expect(
      service.commitWorkflowOnly('u', 'o', 'r', 'main', 'yaml', {
        delivery: 'pull-request',
      }),
    ).rejects.toThrow('refused');
    expect(calls.map((c) => c.split(' ')[0])).toEqual([
      'createRef',
      'deleteRef',
    ]);
  });

  it('puts the commit on a branch named after it, so two attempts do not collide', async () => {
    const { service, calls } = build();
    await service.commitWorkflowFiles(
      'u1',
      'o',
      'r',
      'main',
      'on: push',
      undefined,
      'pull-request',
    );

    expect(calls[0]).toContain('abcdef1');
  });

  /**
   * V3 is the path the product calls. Until this block existed, `pull-request`
   * was reachable only through the V1 method above — the ability to propose was
   * in the codebase and nowhere in the product.
   */
  describe('the per-app workflow, which is the one the product commits', () => {
    it('pushes by default', async () => {
      const { service, calls } = build();
      const result = await service.commitWorkflowOnly(
        'u1',
        'o',
        'r',
        'main',
        'on: push',
        { workflowFileName: 'flui-their-app.yml' },
      );

      expect(calls).toEqual(['updateRef heads/main']);
      expect(result.pullRequestUrl).toBeUndefined();
      expect(result.workflowUrl).toContain(
        '/blob/main/.github/workflows/flui-their-app.yml',
      );
    });

    it('proposes when asked, and leaves the branch where it was', async () => {
      const { service, calls } = build();
      const result = await service.commitWorkflowOnly(
        'u1',
        'o',
        'r',
        'main',
        'on: push',
        { workflowFileName: 'flui-their-app.yml', delivery: 'pull-request' },
      );

      expect(calls.some((c) => c.startsWith('updateRef'))).toBe(false);
      expect(calls[1]).toBe('pr flui/deploy-workflow-abcdef1 -> main');
      expect(result.pullRequestUrl).toBe('https://github.com/o/r/pull/7');
    });

    it('points the file link at the proposed branch, not at one that has no such file', async () => {
      const { service } = build();
      const result = await service.commitWorkflowOnly(
        'u1',
        'o',
        'r',
        'main',
        'on: push',
        { workflowFileName: 'flui-their-app.yml', delivery: 'pull-request' },
      );

      expect(result.workflowUrl).toBe(
        'https://github.com/o/r/blob/flui/deploy-workflow-abcdef1/.github/workflows/flui-their-app.yml',
      );
    });

    it('says it is the deployment workflow unless told otherwise', async () => {
      const { service, calls, written } = build();
      const commit = (options: object) =>
        service.commitWorkflowOnly('u1', 'o', 'r', 'main', 'on: push', {
          workflowFileName: 'flui-their-app.yml',
          delivery: 'pull-request',
          ...options,
        });
      await commit({});
      await commit({
        message: 'other message',
        proposal: { branch: 'flui/other', title: 'Other', body: 'Other' },
      });
      expect(written).toEqual([
        'chore: add Flui deployment workflow',
        'Add the Flui deployment workflow',
        'other message',
        'Other',
      ]);
      expect(calls.at(-1)).toBe('pr flui/other-abcdef1 -> main');
    });

    it('takes away only the file it is given, when it is given nothing for it', async () => {
      const { service, trees } = build();
      const file = { workflowFileName: 'preview-flui-app.yml' };
      await service.commitWorkflowOnly('u1', 'o', 'r', 'main', null, file);
      await service.commitWorkflowOnly('u1', 'o', 'r', 'main', 'on: x', file);
      const entry = {
        path: '.github/workflows/preview-flui-app.yml',
        mode: '100644',
        type: 'blob',
      };
      expect(trees).toEqual([
        [{ ...entry, sha: null }],
        [{ ...entry, content: 'on: x' }],
      ]);
    });
  });
});
