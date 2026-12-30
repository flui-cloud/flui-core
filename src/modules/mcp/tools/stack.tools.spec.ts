jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { ACTION_CYCLE_KEY } from '../../action-cycle/action-cycle.decorator';
import { StacksController } from '../../stacks/controllers/stacks.controller';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { McpApiError } from '../services/mcp-api.client';
import { isOfferedToGuest } from '../services/sandbox-tool-visibility';
import { McpToolContext, runTool, toolInputSchema } from './mcp-tool.util';
import { STACK_TOOLS } from './stack.tools';

const P = '3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const S = '7a1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const A = '9b1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';

async function call(name: string, args: Record<string, unknown>) {
  const sent: unknown[][] = [];
  const send =
    (method: string) =>
    async (...rest: unknown[]) => {
      sent.push([method, ...rest]);
      return method === 'DELETE' ? undefined : { id: S };
    };
  const ctx = {
    user: { userId: 'u1', email: 'agent@example.test' },
    scopes: new Set<string>([MCP_SCOPE.APP_READ, MCP_SCOPE.APP_WRITE]),
    allowDestructive: false,
    surface: 'mcp',
    actor: { kind: 'agent', keyId: 'k1' },
    audit: { record: jest.fn().mockResolvedValue(undefined) },
    api: {
      get: send('GET'),
      post: send('POST'),
      put: send('PUT'),
      patch: send('PATCH'),
      delete: send('DELETE'),
    },
  } as unknown as McpToolContext;
  const tool = STACK_TOOLS.find((t) => t.name === name);
  const result = (await runTool(ctx, tool, args)) as {
    content: Array<{ text: string }>;
  };
  return { sent, text: result.content[0].text };
}

describe('stack tools', () => {
  it('writes only through routes that wait for a person when an agent calls', () => {
    const asks = Object.getOwnPropertyNames(StacksController.prototype)
      .map((method) =>
        Reflect.getMetadata(
          ACTION_CYCLE_KEY,
          StacksController.prototype[method as keyof StacksController],
        ),
      )
      .filter(Boolean)
      .map((declared) => declared.action);
    const writes = STACK_TOOLS.filter((t) => t.scope === MCP_SCOPE.APP_WRITE);
    expect(writes.flatMap((t) => t.routes).sort()).toEqual(asks.sort());
    expect(asks).toHaveLength(5);
  });

  it('offers none of them to a sandbox guest', () => {
    expect(STACK_TOOLS.filter((t) => isOfferedToGuest(t))).toEqual([]);
  });

  it('dissolves the group and says that the applications stay', async () => {
    const { sent, text } = await call('stack_dissolve', {
      projectId: P,
      stackId: S,
    });
    expect(sent).toEqual([['DELETE', `/projects/${P}/stacks/${S}`]]);
    expect(text).toContain('keep running, with their data');
  });

  it('names the temporary instances that go away with the stack only when given', async () => {
    const { sent } = await call('stack_dissolve', {
      projectId: P,
      stackId: S,
      removeInstances: [A],
    });
    expect(sent).toEqual([
      ['DELETE', `/projects/${P}/stacks/${S}`, { removeInstances: [A] }],
    ]);
  });

  it('leaves sharing out of the request when it was not given', async () => {
    const components = [{ applicationId: A, name: 'api' }];
    const { sent } = await call('stack_set_components', {
      projectId: P,
      stackId: S,
      components,
    });
    expect(sent).toEqual([
      ['PUT', `/projects/${P}/stacks/${S}/components`, { components }],
    ]);
    expect(sent[0][2]).not.toHaveProperty('sharedDependencies');
  });

  it('reads a stack nobody saved by the id the list gives', async () => {
    const { sent } = await call('stack_get', {
      projectId: P,
      stackId: `install:${A}`,
    });
    expect(sent).toEqual([['GET', `/projects/${P}/stacks/install%3A${A}`]]);
  });

  it('tells the truth about an import that outlives the call', async () => {
    const tool = STACK_TOOLS.find((t) => t.name === 'stack_import');
    const failing = (reason: string) => ({
      api: {
        post: async () => {
          throw new McpApiError(
            undefined,
            reason,
            'POST',
            '/x',
            undefined,
            reason,
          );
        },
      },
    });
    const said = (args: object, reason = 'timeout of 120000ms exceeded') =>
      tool
        .run(
          { projectId: P, clusterId: S, manifest: 'x', ...args },
          failing(reason) as never,
        )
        .then(String, (e: Error) => e);
    const running = (await said({})) as Error;
    expect(running).not.toBeInstanceOf(McpApiError);
    expect(running.message).toMatch(/may still be running/);
    expect(running.message).toMatch(/Do not import it again now/);
    expect(running.message).toMatch(/planOnly true/);
    expect(await said({ planOnly: true })).toBeInstanceOf(McpApiError);
    expect(await said({}, 'connect ECONNREFUSED')).toBeInstanceOf(McpApiError);
  });

  it('has no way to send the value of a variable', async () => {
    const sent = { projectId: P, clusterId: S, manifest: 'kind: Stack' };
    const tool = STACK_TOOLS.find((t) => t.name === 'stack_import');
    expect(Object.keys(tool.inputSchema)).not.toContain('values');
    expect((await call('stack_import', sent)).sent).toEqual([
      [
        'POST',
        `/projects/${P}/stacks/import`,
        { clusterId: S, manifest: 'kind: Stack' },
      ],
    ]);
  });

  it.each([
    ['stack_dissolve', { projectId: P, stackId: '..' }],
    ['stack_dissolve', { projectId: P, stackId: `install:${A}` }],
    ['stack_get', { projectId: '..', stackId: S }],
    ['stack_get', { projectId: P, stackId: '..' }],
  ])('%s refuses an id that is not one: %j', (name, args) => {
    const tool = STACK_TOOLS.find((t) => t.name === name);
    const schema = toolInputSchema(tool.inputSchema);
    expect(schema.safeParse(args).success).toBe(false);
    expect(schema.safeParse({ projectId: P, stackId: S }).success).toBe(true);
  });
});
