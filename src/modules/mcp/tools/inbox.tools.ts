import { z } from 'zod';
import type { InboxDto } from '../../inbox/dto/inbox.dto';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { ToolDef, coerceNumber, defineTool } from './mcp-tool.util';
import { untrustedDeep } from './untrusted-text';

const TEXT_MAX = 400;

export const INBOX_TOOLS: ToolDef[] = [
  defineTool({
    name: 'inbox_list',
    routes: ['GET /inbox'],
    description:
      'What the person was told lately, last changed first: operations that ended, scheduled runs that failed, problems of their applications and servers. Use it to answer "what happened while I was away" or "did anything fail". `state`: failed and attention need somebody, done is over. It is a summary: read the application, its runs or its logs before you conclude anything. Your own requests are not here, use request_list. You cannot mark items as read or archive them.',
    scope: MCP_SCOPE.OBS_READ,
    inputSchema: {
      unread_only: z.boolean().optional(),
      limit: coerceNumber(z.number().int().min(1).max(100)).optional(),
    },
    run: async (args, ctx) => {
      const inbox = await ctx.api.get<InboxDto>('/inbox');
      const items = (inbox.items ?? []).filter(
        (i) => !args.unread_only || !i.read,
      );
      return {
        total: items.length,
        items: items.slice(0, args.limit ?? 20).map((i) => ({
          kind: i.kind,
          state: i.state,
          title: i.title,
          body: i.body,
          application_id: i.applicationId,
          cluster_id: i.clusterId,
          read: i.read,
          changed_at: i.changedAt,
        })),
      };
    },
    forModel: (data) => untrustedDeep(data, TEXT_MAX),
  }),
];
