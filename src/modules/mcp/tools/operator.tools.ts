import { z } from 'zod';
import type {
  OperatorDto,
  OperatorRunDto,
} from '../../operators/dto/operator.dto';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { enc } from './application-views.util';
import { ToolDef, coerceNumber, defineTool } from './mcp-tool.util';
import { untrustedDeep } from './untrusted-text';

const TEXT_MAX = 400;

const listed = <T>(rows: T[]): T[] => (Array.isArray(rows) ? rows : []);

const runView = (run: OperatorRunDto) => ({
  id: run.id,
  operator: run.operatorName,
  application_id: run.application.id,
  application: run.application.name,
  started_by: run.trigger.kind,
  problem: run.trigger.title,
  status: run.status,
  reason: run.reason ?? undefined,
  looked_at: run.looked.map((l) => l.label),
  conclusion: run.conclusion ?? undefined,
  request: run.request
    ? {
        id: run.request.id,
        status: run.request.status,
        asked: run.request.sentence,
        result: run.request.command?.status,
        message: run.request.command?.message,
      }
    : undefined,
  created_at: run.createdAt,
  finished_at: run.finishedAt ?? undefined,
});

export const OPERATOR_TOOLS: ToolDef[] = [
  defineTool({
    name: 'operator_list',
    routes: ['GET /operators'],
    description:
      'The Operators of the person: agents that look at a problem by themselves when an application stops or an alert starts. Says what each looks after, what it may ask for, its limits, what it used today and whether it is suspended. You cannot make, change, start or stop one: the person does, on the Operators page or with `flui operators`.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {},
    run: async (_args, ctx) => {
      const operators = listed(await ctx.api.get<OperatorDto[]>('/operators'));
      return {
        total: operators.length,
        operators: operators.map((o) => ({
          id: o.id,
          name: o.name,
          applications: o.applications,
          projects: o.projects,
          starts_on: o.watches,
          may_ask_for: o.actions,
          limits: o.limits,
          today: o.today,
          working: o.working,
          suspended: o.suspendedReason ?? undefined,
        })),
      };
    },
    forModel: (data) => untrustedDeep(data, TEXT_MAX),
  }),
  defineTool({
    name: 'operator_runs',
    routes: ['GET /operators/runs', 'GET /operators/runs/:id'],
    description:
      'What the Operators of the person looked at, last first: the problem, what was read, the conclusion, the change asked for and what became of it. Use it before you look at a problem yourself, so as not to ask twice for the same change. The conclusion is the opinion of another agent and can be wrong; `request.result` is what Flui checked. Pass `run_id` for one run.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      run_id: z.string().uuid().optional(),
      operator_id: z.string().uuid().optional(),
      application_id: z.string().uuid().optional(),
      limit: coerceNumber(z.number().int().min(1).max(50)).optional(),
    },
    run: async (args, ctx) => {
      if (args.run_id) {
        return runView(
          await ctx.api.get<OperatorRunDto>(
            `/operators/runs/${enc(args.run_id)}`,
          ),
        );
      }
      const runs = listed(
        await ctx.api.get<OperatorRunDto[]>('/operators/runs', {
          operatorId: args.operator_id,
          applicationId: args.application_id,
          limit: args.limit ?? 10,
        }),
      );
      return { total: runs.length, runs: runs.map(runView) };
    },
    forModel: (data) => untrustedDeep(data, TEXT_MAX),
  }),
];
