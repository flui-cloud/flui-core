import { z } from 'zod';
import type {
  LogEventsDto,
  LogOverviewDto,
  LogsDto,
  SignInsDto,
} from '../../logs/log.dto';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import {
  ToolDef,
  coerceNumber,
  defineTool,
  durationToMs,
} from './mcp-tool.util';
import { untrustedDeep } from './untrusted-text';

const TEXT_MAX = 300;

const SINCE = z
  .string()
  .optional()
  .describe('How far back: "15m", "1h" (default), "24h", "7d".');

const from = (since: string | undefined): string | undefined => {
  const ms = since ? durationToMs(since) : undefined;
  return ms ? new Date(Date.now() - ms).toISOString() : undefined;
};

export const LOG_TOOLS: ToolDef[] = [
  defineTool({
    name: 'log_overview',
    routes: ['GET /logs/overview', 'GET /logs/events'],
    summary:
      'Which application, server or part of Flui wrote errors and warnings lately, and what happened meanwhile.',
    description:
      'Where to look when it is not clear what is wrong: every source the person may read with how many errors and warnings it wrote, most errors first, and what happened in the same time (problems, their end, updates and restarts). Counts and names only, no lines. Sources that wrote no error and no warning are only counted in `quiet`. `infrastructure` false means servers and Flui itself are left out because the person does not manage them. Go on with log_search or app_logs for the lines.',
    scope: MCP_SCOPE.OBS_READ,
    inputSchema: { since: SINCE, clusterId: z.string().optional() },
    run: async (args, ctx) => {
      const query = { from: from(args.since), clusterId: args.clusterId };
      const [overview, { events }] = await Promise.all([
        ctx.api.get<LogOverviewDto>('/logs/overview', query),
        ctx.api.get<LogEventsDto>('/logs/events', query),
      ]);
      const sources = overview.sources ?? [];
      const loud = sources.filter((s) => s.errors || s.warnings);
      return {
        from: overview.from,
        to: overview.to,
        infrastructure: overview.infrastructure,
        sources: loud
          .sort((a, b) => b.errors - a.errors || b.warnings - a.warnings)
          .slice(0, 30)
          .map(({ kind, id, name, errors, warnings }) => ({
            kind,
            id: id ?? undefined,
            name,
            errors,
            warnings,
          })),
        quiet: sources.length - loud.length,
        happened: (events ?? [])
          .slice(0, 30)
          .map(({ kind, at, title, detail }) => ({
            kind,
            at,
            title,
            detail: detail ?? undefined,
          })),
      };
    },
    forModel: (data) => untrustedDeep(data, TEXT_MAX),
  }),
  defineTool({
    name: 'log_search',
    routes: ['GET /logs'],
    summary:
      'Search what applications, servers and Flui wrote, in one list, and show it to the user. You see only counts.',
    description:
      'Find lines without knowing which application wrote them, and DISPLAY them to the user: all the applications the person may read and, if they manage the infrastructure, the servers and Flui itself. Narrow with `search` (plain text, any case), `level` ("warning" brings the errors too), `since`, `applicationIds`, `serverIds` or `flui`. The same line repeated within ten minutes is one, with how many times. For one known application prefer app_logs. IMPORTANT: you receive only how many lines each source has, never the lines: do not quote or diagnose them from this call.',
    scope: MCP_SCOPE.OBS_READ,
    inputSchema: {
      search: z.string().max(200).optional(),
      level: z.enum(['all', 'warning', 'error']).optional(),
      since: SINCE,
      applicationIds: z.array(z.string()).max(50).optional(),
      serverIds: z.array(z.string()).max(50).optional(),
      flui: z.boolean().optional(),
      limit: coerceNumber(z.number().int().min(10).max(1000)).optional(),
    },
    run: async (args, ctx) => {
      const { lines, before } = await ctx.api.get<LogsDto>('/logs', {
        search: args.search,
        level: args.level,
        from: from(args.since),
        applications: args.applicationIds?.join(','),
        servers: args.serverIds?.join(','),
        flui: args.flui,
        limit: args.limit,
      });
      return {
        count: lines?.length ?? 0,
        more: !!before,
        logs: (lines ?? []).map((line) => ({
          timestamp: line.at,
          level: line.level,
          message: line.text,
          app: line.source.name,
          pod: line.part ?? undefined,
          times: line.times,
        })),
      };
    },
    forModel: (data) => {
      const { count, more, logs } = data as {
        count: number;
        more: boolean;
        logs: Array<{ app: string }>;
      };
      const by = new Map<string, number>();
      for (const { app } of logs) by.set(app, (by.get(app) ?? 0) + 1);
      return {
        count,
        more,
        by_source: untrustedDeep(
          [...by].map(([source, lines]) => ({ source, lines })),
          TEXT_MAX,
        ),
        displayed: true,
        note: count
          ? 'The lines are shown to the user and are NOT in this result: do not claim to quote or analyze them. If they want analysis they select lines and send them to you.'
          : 'No line matched. Widen `since` or loosen the filters once before saying there is nothing.',
      };
    },
  }),
  defineTool({
    name: 'server_sign_ins',
    routes: ['GET /logs/sign-ins'],
    summary:
      'Who tried to sign in to a server over SSH and was refused, and who got in.',
    description:
      "Refused SSH connections to one server by address and by the name they tried, and the sign-ins that worked, read from what the server's SSH wrote. Use it after an alert about failed sign-ins, or to answer \"did anybody get in\". `refused_then_in` true is the one that matters: an address that was refused also got in without a certificate of Flui, so say it first. Refusals alone are ordinary for a server open to the internet. A sign-in with a certificate is Flui's own. Names and addresses are text taken from the server's log. Needs serverId, a node of a cluster.",
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: { serverId: z.string(), since: SINCE },
    run: async (args, ctx) => {
      const seen = await ctx.api.get<SignInsDto>('/logs/sign-ins', {
        server: args.serverId,
        from: from(args.since),
      });
      return {
        server: seen.server?.name,
        from: seen.from,
        to: seen.to,
        refused: seen.refused,
        refused_then_in: seen.refusedThenIn,
        addresses: seen.addresses,
        names_tried: seen.names,
        got_in: seen.accepted,
        days_with_refusals_of_7: seen.daysWithRefusals,
        partial: seen.partial || undefined,
      };
    },
    forModel: (data) => untrustedDeep(data, TEXT_MAX),
  }),
];
