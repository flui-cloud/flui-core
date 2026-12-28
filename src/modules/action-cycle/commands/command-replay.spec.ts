import { readFileSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { BadRequestException, ExecutionContext } from '@nestjs/common';
import { ActionCycleController } from '../action-cycle.controller';
import { ActionCycleDecl } from '../action-cycle.decorator';
import { ActionCycleGuard } from '../action-cycle.guard';
import { PROPOSAL_DECISION } from '../action-cycle.core';
import { buildCycle } from '../testing/cycle.harness-spec';
import { actorFromRequest } from '../../auth/utils/actor.util';
import { McpApiClient, replayNote } from '../../mcp/services/mcp-api.client';
import { runTool } from '../../mcp/tools/mcp-tool.util';
import {
  DELEGATED_COMMAND,
  REPLAYED_AT_HEADER,
  REPLAYED_REQUEST_HEADER,
} from './delegated-command';

const DEPLOY: ActionCycleDecl = {
  action: 'POST /applications/:id/deploy',
  bind: ['id'],
  sentence: 'deploy application {id}',
  outcome: 'returned',
};

const request = (headers: Record<string, string> = {}, key?: string) => ({
  user: { userId: 'owner', scopes: ['mcp:app:write'] },
  method: 'POST',
  path: '/api/v1/applications/app-1/deploy',
  params: { id: 'app-1' },
  headers,
  ...(key ? { key } : {}),
});

const build = () => {
  const cycle = buildCycle({ decls: [DEPLOY] });
  const response = {
    headers: {} as Record<string, string>,
    finish: undefined as (() => void) | undefined,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    once(_event: string, done: () => void) {
      this.finish = done;
    },
  };
  const guard = new ActionCycleGuard(
    { getAllAndOverride: () => DEPLOY } as never,
    cycle.service,
    { departed: jest.fn(), waiting: jest.fn(), refused: jest.fn() } as never,
  );
  const call = (req: unknown) =>
    guard.canActivate({
      getType: () => 'http',
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => response,
      }),
    } as unknown as ExecutionContext);
  return {
    cycle,
    response,
    call,
    controller: new ActionCycleController(cycle.service),
  };
};

async function allowed() {
  const world = build();
  const raised = await world.call(request()).catch((e) => e.getResponse());
  await world.cycle.service.decideProposal(
    raised.proposalId,
    { userId: 'owner' },
    PROPOSAL_DECISION.ONCE,
  );
  await world.cycle.executor.idle();
  return { ...world, id: raised.proposalId as string };
}

describe('an earlier answer, on the wire', () => {
  it('is marked, and counts as given only when the response has left', async () => {
    const { call, response, cycle, id } = await allowed();
    await call(request());
    expect(response.headers).toEqual({
      [REPLAYED_REQUEST_HEADER]: id,
      [REPLAYED_AT_HEADER]: expect.stringMatching(/^\d{4}-/),
    });
    expect(cycle.commands.rows[0].collectedAt).toBeUndefined();
    response.finish?.();
    await new Promise(setImmediate);
    expect(cycle.commands.rows[0].collectedAt).toBeInstanceOf(Date);
  });

  it('counts as given when the agent reads its request, and not when the person does', async () => {
    const { controller, cycle, id } = await allowed();
    const person = { user: { userId: 'owner', scopes: ['openid'] } };
    await controller.getProposal(person as never, id);
    expect(cycle.commands.rows[0].collectedAt).toBeUndefined();
    await controller.getProposal(request() as never, id);
    expect(cycle.commands.rows[0].collectedAt).toBeInstanceOf(Date);
  });

  it('refuses a key too long to be kept', async () => {
    await expect(
      build().call(request({ 'idempotency-key': 'k'.repeat(201) })),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('an agent without a key of its own', () => {
  it('reads what it asked for, and nothing another agent did', async () => {
    const { controller, cycle, id } = await allowed();
    await expect(
      controller.getProposal(request() as never, id),
    ).resolves.toMatchObject({ id });
    cycle.proposals.rows[0].keyId = 'key-1';
    await expect(
      controller.getProposal(request() as never, id),
    ).rejects.toMatchObject({ status: 404 });
    await expect(controller.listProposals(request() as never)).resolves.toEqual(
      [],
    );
  });
});

it('keeps an approved command acting as the agent that asked', () => {
  const actor = { kind: 'agent' as const, keyId: 'key-1' };
  expect(
    actorFromRequest({
      user: { scopes: [] },
      [DELEGATED_COMMAND]: { actor } as never,
    }),
  ).toEqual(actor);
});

describe('a tool that gets an earlier answer', () => {
  let server: Server;
  let replayed = true;
  beforeAll(async () => {
    server = createServer((_req, res) => {
      if (replayed) {
        res.setHeader(REPLAYED_REQUEST_HEADER, 'request-1');
        res.setHeader(REPLAYED_AT_HEADER, '2027-01-02T03:04:05.000Z');
      }
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
    await new Promise<void>((up) => server.listen(0, '127.0.0.1', up));
  });
  afterAll(() => new Promise((down) => server.close(down)));

  const run = async () => {
    const { port } = server.address() as AddressInfo;
    const client = new McpApiClient({
      get: (key: string) =>
        key === 'MCP_SELF_API_URL' ? `http://127.0.0.1:${port}` : undefined,
    } as never);
    const result = await runTool(
      {
        user: { userId: 'owner' },
        actor: { kind: 'agent' },
        scopes: new Set(['mcp:app:write']),
        audit: { record: () => Promise.resolve() },
        surface: 'mcp',
        api: client.for({ authorization: 'Bearer x' }, 'mcp'),
      } as never,
      {
        name: 'app_restart',
        description: '',
        inputSchema: {},
        scope: 'mcp:app:write',
        run: (_args: unknown, ctx: { api: { post: (p: string) => unknown } }) =>
          ctx.api.post('/applications/app-1/restart'),
      } as never,
      {},
    );
    return JSON.stringify(result);
  };

  it('is told that nothing ran again', async () => {
    replayed = true;
    expect(await run()).toContain('the call did not run again');
    expect(
      replayNote({ requestId: 'request-1', at: '2027-01-02T03:04:05.000Z' }),
    ).toContain('2027-01-02T03:04:05.000Z');
  });

  it('is told nothing of the kind when the call did run', async () => {
    replayed = false;
    expect(await run()).not.toContain('did not run again');
  });
});

it('puts nothing between the mark of a departure and the route', () => {
  const app = readFileSync(join(__dirname, '../../../app.module.ts'), 'utf8');
  const imports = /@Module\(\{\s*imports: \[([\s\S]*?)\n {2}\],/.exec(app)?.[1];
  expect(imports?.trim().split('\n').at(-1)?.trim()).toBe(
    'CommandReplayModule,',
  );
});
