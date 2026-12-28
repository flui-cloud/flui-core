import { z } from 'zod';
import type { ActionRequestDto } from '../../action-cycle/dto/action-request.dto';
import { PROPOSAL_STATUS } from '../../action-cycle/action-cycle.core';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { ToolDef, coerceNumber, defineTool } from './mcp-tool.util';

const LOOK_EVERY_MS = 2_000;
const MOST_SECONDS = 50;

/** What an agent needs to report the outcome; the rest is for the person deciding. */
function requestView(request: ActionRequestDto) {
  return {
    requestId: request.id,
    request: request.sentence,
    clause: request.clause,
    risks: request.risks,
    destination: request.destination,
    status: request.status,
    waitingForThePerson: request.open,
    target: request.target
      ? {
          type: request.target.type,
          id: request.target.id,
          name: request.target.name,
        }
      : undefined,
    operationKey: request.operationKey ?? undefined,
    expiresAt: request.open ? request.expiresAt : undefined,
    decidedAt: request.decidedAt ?? undefined,
    createdAt: request.createdAt,
    command: request.command,
  };
}

/** Nothing about it will change by waiting a little longer. */
function atRest(request: ActionRequestDto): boolean {
  if (request.command) {
    return request.command.finished || request.command.status === 'UNCERTAIN';
  }
  return !request.open;
}

export const REQUEST_TOOLS: ToolDef[] = [
  defineTool({
    name: 'request_get',
    routes: ['GET /agent/proposals/:id'],
    description:
      'Read one request of yours: whether the person answered, and what became of it. Call it after a tool returned approval_required or approved_in_progress, with the requestId it gave. `command.status` is the outcome: SUCCEEDED was checked on the running system; FAILED and BLOCKED did not happen (`message` says why); UNCERTAIN must not be sent again; the others are still under way. `waitSeconds` (up to 50) holds the answer until something settles.',
    scope: MCP_SCOPE.ONBOARDING_READ,
    inputSchema: {
      requestId: z.uuid(),
      waitSeconds: coerceNumber(
        z.number().int().min(0).max(MOST_SECONDS),
      ).optional(),
    },
    run: async (args, ctx) => {
      const until = Date.now() + (args.waitSeconds ?? 0) * 1000;
      for (;;) {
        const request = await ctx.api.get<ActionRequestDto>(
          `/agent/proposals/${encodeURIComponent(args.requestId)}`,
        );
        if (atRest(request) || Date.now() + LOOK_EVERY_MS > until) {
          return requestView(request);
        }
        await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
      }
    },
  }),
  defineTool({
    name: 'request_list',
    routes: ['GET /agent/proposals'],
    description:
      'List the requests this key has raised, newest first, with their outcome. Use it at the start of a session to pick up what a person answered while you were away.',
    scope: MCP_SCOPE.ONBOARDING_READ,
    inputSchema: {
      status: z.enum(PROPOSAL_STATUS).optional(),
      limit: coerceNumber(z.number().int().min(1).max(100)).optional(),
    },
    run: async (args, ctx) => {
      const requests = await ctx.api.get<ActionRequestDto[]>(
        '/agent/proposals',
        args.status ? { status: args.status } : undefined,
      );
      return (Array.isArray(requests) ? requests : [])
        .slice(0, args.limit ?? 20)
        .map(requestView);
    },
  }),
];
