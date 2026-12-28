import { AssistantPendingActionsService } from './assistant-pending-actions.service';
import { AssistantToolExecutionService } from './assistant-tool-execution.service';
import { describePending } from './assistant-turn.util';
import type { AgentRunContext } from './assistant-agent.service';
import { assentInChat, underWay } from './agent-pause.util';
import { AgentToolStep } from '../interfaces/agent';
import { ToolCall } from '../interfaces/chat-completion';
import { McpApiError } from '../../mcp/services/mcp-api.client';
import { COMMAND_CODE } from '../../action-cycle/commands/command.core';
import { ACTION_PROPOSAL_CODE } from '../../action-cycle/action-cycle.core';
import { findTool } from '../../mcp/tools/tool-registry';

const PATH = '/applications/app-1/restart';
const command = (code: string, message = 'It is being carried out.') => ({
  code,
  proposalId: 'request-1',
  sentence: 'Restart shop',
  message,
});
const commandError = (code: string, message?: string) =>
  new McpApiError(
    code === COMMAND_CODE.RUNNING ? 202 : 409,
    'answer',
    'POST',
    PATH,
    code,
    undefined,
    undefined,
    command(code, message),
  );
const refusal = (nameToType?: string) => ({
  proposalId: 'request-1',
  action: 'POST /applications/:appId/restart',
  sentence: 'Restart shop',
  offersAlways: false,
  estimateWithheld: false,
  nameToType,
});
const asked = (nameToType?: string) =>
  new McpApiError(
    403,
    'asked',
    'POST',
    PATH,
    ACTION_PROPOSAL_CODE,
    undefined,
    refusal(nameToType) as never,
  );

const restart: ToolCall = {
  id: 'call-1',
  type: 'function',
  function: {
    name: 'app_restart',
    arguments: JSON.stringify({ id: 'app-1' }),
  },
};

/** A chat whose tool calls get `answers` one after the other. */
function chat(answers: (Error | Record<string, unknown>)[]) {
  const sent: string[] = [];
  const decided: unknown[] = [];
  const post = async (path: string) => {
    sent.push(path);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const ctx = {
    user: { userId: 'user-1', roles: {} },
    scopes: new Set([findTool('app_restart')?.scope]),
    isSandbox: false,
    allowDestructive: true,
    surface: 'assistant',
    audit: { record: jest.fn(async () => undefined) },
    api: { get: async () => ({}), post, patch: post, put: post, delete: post },
    asPerson: {
      post: async (path: string, body: unknown) => {
        decided.push([path, body]);
        return {};
      },
    },
  } as unknown as AgentRunContext;
  const audit = { record: jest.fn(async () => undefined) } as never;
  const routes = { reaches: () => true } as never;
  const pendingActions = new AssistantPendingActionsService(audit, routes);
  const execution = new AssistantToolExecutionService(
    audit,
    routes,
    pendingActions,
    {
      confirmed: async () => new Set(['call-1']),
      remember: async () => undefined,
    } as never,
  );
  return { ctx, sent, decided, pendingActions, execution };
}

async function confirmed(c: ReturnType<typeof chat>) {
  const steps: AgentToolStep[] = [];
  const content = await (
    c.execution as unknown as {
      callTool: (call: Record<string, unknown>) => Promise<string>;
    }
  ).callTool({
    tc: restart,
    ctx: c.ctx,
    def: findTool('app_restart'),
    args: { id: 'app-1' },
    steps,
    executed: new Map(),
    assented: true,
  });
  return { steps, content };
}

describe('a call the person already allowed', () => {
  it('is reported as under way in the chat, with no second question', async () => {
    const c = chat([commandError(COMMAND_CODE.RUNNING)]);
    const { pending, settled } = await c.pendingActions.collectPending(
      [restart],
      c.ctx,
      new Set(),
      new Map(),
    );
    expect(pending).toHaveLength(0);
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ ok: true, toolCallId: 'call-1' });
    expect(settled[0].content).toContain('in_progress');
    expect(settled[0].content).toContain('request-1');
  });

  it.each([COMMAND_CODE.FAILED, COMMAND_CODE.UNCERTAIN])(
    'is never reported as done when it is %s',
    async (code) => {
      const c = chat([commandError(code, 'The new copy did not start.')]);
      const { pending, settled } = await c.pendingActions.collectPending(
        [restart],
        c.ctx,
        new Set(),
        new Map(),
      );
      expect(pending).toHaveLength(0);
      expect(settled[0].ok).toBe(false);
      expect(settled[0].content).toContain('The new copy did not start.');
    },
  );

  it('says it started, not that it finished, right after the yes', async () => {
    const c = chat([asked(), commandError(COMMAND_CODE.RUNNING)]);
    const { steps, content } = await confirmed(c);
    expect(c.sent).toHaveLength(2);
    expect(c.decided).toEqual([
      ['/agent/proposals/request-1/decide', { decision: 'once' }],
    ]);
    expect(JSON.parse(content)).toMatchObject({ status: 'in_progress' });
    expect(steps).toEqual([
      expect.objectContaining({ ok: true, toolCallId: 'call-1' }),
    ]);
    expect(underWay(command(COMMAND_CODE.RUNNING)).note).toMatch(
      /never that it is finished/,
    );
  });
});

describe('a call that takes the name of what it destroys', () => {
  it('is not allowed by a click alone', async () => {
    const c = chat([asked('shop')]);
    const { steps } = await confirmed(c);
    expect(c.decided).toHaveLength(0);
    expect(c.sent).toHaveLength(1);
    expect(steps[0].ok).toBe(false);
  });

  it('sends the name the person typed for the API to judge', async () => {
    const c = chat([asked('shop'), { ok: true }]);
    (c.ctx as { typedNames?: Record<string, string> }).typedNames = {
      'call-1': 'shop',
    };
    await confirmed(c);
    expect(c.decided).toEqual([
      [
        '/agent/proposals/request-1/decide',
        { decision: 'once', confirmName: 'shop' },
      ],
    ]);
  });

  it('stays unanswered when the API refuses the name', async () => {
    const post = jest.fn(async () => {
      throw new Error('CONFIRMATION_NAME_MISMATCH');
    });
    expect(
      await assentInChat({ post } as never, refusal('shop') as never, 'shp'),
    ).toBe(false);
  });
});

describe('a call about an application that was deleted', () => {
  const ID = 'c2c823f4-dd01-4603-83fd-d43aa02ab5a1';
  it.each([
    [ID, 'does not manage this application'],
    ['shop', 'app_list'],
  ])('asks nobody and does nothing (%s)', async (id, says) => {
    const c = chat([]);
    c.ctx.api.get = (async () => {
      throw new McpApiError(404, 'not found', 'GET', `/applications/${id}`);
    }) as never;
    const { pending, settled } = await c.pendingActions.collectPending(
      [callOf('call-1', 'app_restart', { id })],
      c.ctx,
      new Set(),
      new Map(),
    );
    expect(pending).toEqual([]);
    expect(c.sent).toEqual([]);
    expect(settled[0]).toMatchObject({ ok: false, toolCallId: 'call-1' });
    expect(settled[0].content).toContain(says);
  });
});

describe('what a card tells', () => {
  const card = (
    name: string,
    args: Record<string, unknown>,
    get: (path: string) => Promise<unknown>,
    app?: { name: string },
  ) =>
    describePending(
      name,
      args,
      { api: { get } } as never,
      app && (args.srcAppId as string),
      app,
    );

  it('keeps two different calls of one tool apart', async () => {
    const none = async () => ({});
    const one = await card('schedule_trigger', { name: 'a' }, none);
    const two = await card('schedule_trigger', { name: 'b' }, none);
    expect(one.groupKey).not.toBe(two.groupKey);
  });

  it('says where an application goes, and which ids that covers', async () => {
    const args = { srcAppId: 'a1', targetClusterId: 'c1', cutover: 'manual' };
    const app = { name: 'shop' };
    expect(
      await card('migrate_app', args, async () => ({ name: 'north' }), app),
    ).toMatchObject({
      label: 'Move shop to north',
      told: ['srcAppId', 'targetClusterId'],
    });
    expect(
      await card(
        'migrate_app',
        args,
        async () => {
          throw new Error('timeout');
        },
        app,
      ),
    ).toMatchObject({
      label: 'Move shop to another cluster',
      told: ['srcAppId'],
    });
  });
});

function callOf(id: string, name: string, args: unknown): ToolCall {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}
