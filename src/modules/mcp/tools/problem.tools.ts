import { z } from 'zod';
import type { ProblemsDto } from '../../problems/problem.dto';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { ToolDef, coerceNumber, defineTool } from './mcp-tool.util';
import { untrustedDeep } from './untrusted-text';

const TEXT_MAX = 400;

export const PROBLEM_TOOLS: ToolDef[] = [
  defineTool({
    name: 'problem_list',
    routes: ['GET /problems', 'GET /applications/:id/problems'],
    summary:
      'What is wrong now and why, for one application (id) or for everything; status "over" for past problems.',
    description:
      'What is wrong and why, already worked out: one row per problem of an application, a server or a cluster, with its cause, since when, how many times it was reported and where to look. Start here for "what is wrong", "why is X struggling" or "did X have problems lately". Pass `id` for one application; without it, everything the person may read, and `infrastructure` says whether servers and clusters are included. `status` is open (default), over or all. For the proof go on with app_debug or app_logs. When `end_is_rough` is true nobody said it was over, it only stopped being reported: do not state when it recovered. No rows means Flui recorded nothing, not that all is well: pair it with app_status.',
    scope: MCP_SCOPE.OBS_READ,
    inputSchema: {
      id: z.string().optional(),
      clusterId: z.string().optional(),
      status: z.enum(['open', 'over', 'all']).optional(),
      limit: coerceNumber(z.number().int().min(1).max(100)).optional(),
    },
    run: async (args, ctx) => {
      const path = args.id
        ? `/applications/${encodeURIComponent(args.id)}/problems`
        : '/problems';
      const { problems, open, infrastructure } = await ctx.api.get<ProblemsDto>(
        path,
        {
          clusterId: args.id ? undefined : args.clusterId,
          status: args.status ?? 'open',
          limit: args.limit ?? 20,
        },
      );
      return {
        open,
        ...(args.id ? {} : { infrastructure }),
        problems: (problems ?? []).map((p) => ({
          about: p.subjectKind,
          application_id:
            p.subjectKind === 'application' ? p.subjectId : undefined,
          cluster_id: p.clusterId ?? undefined,
          cause: p.cause,
          title: p.title,
          means: p.means,
          detail: p.detail ?? undefined,
          severity: p.severity,
          look_at: p.place,
          since: p.since,
          ended_at: p.endedAt ?? undefined,
          end_is_rough: p.endIsRough || undefined,
          times: p.times,
          diagnosis_id: p.diagnosisId ?? undefined,
        })),
      };
    },
    forModel: (data) => untrustedDeep(data, TEXT_MAX),
  }),
];
