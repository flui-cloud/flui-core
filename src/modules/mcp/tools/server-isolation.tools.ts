import { z } from 'zod';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { enc } from './application-views.util';
import { ToolDef, defineTool, resolveClusterId } from './mcp-tool.util';

const clusterArg = { clusterId: z.string().optional() };

export const SERVER_ISOLATION_TOOLS: ToolDef[] = [
  defineTool({
    name: 'cluster_server_isolation_set',
    routes: ['PUT /infrastructure/clusters/:clusterId/server-isolation'],
    description:
      "Keep applications that run on the same server apart over IPv6 as well, on every server of a cluster, or stop doing it. New clusters have it on; an older one gets it only when a person asks. Nothing restarts and IPv4 traffic stays as it is, but applications that talk to each other over local IPv6 addresses stop doing so. Turning it off lets an application reach the others on its server whatever their network rules say, and temporary instances of code nobody reviewed are then refused. THIS ASKS A PERSON: it passes through Flui's approval cycle when an agent calls it; stop and tell the user what was asked for. Once they allow it Flui does it by itself: read the outcome with `request_get`, do not call again. Each server confirms it within a few minutes, in cluster_node_maintenance.",
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      enabled: z.boolean().describe('true to keep them apart, false to stop.'),
    },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.put(
        `/infrastructure/clusters/${enc(id)}/server-isolation`,
        { enabled: args.enabled },
      );
    },
  }),
];
