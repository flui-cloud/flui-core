import { z } from 'zod';
import { MOST_NAME_SERVERS } from '../../infrastructure/clusters/utils/name-servers.core';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { enc } from './application-views.util';
import { ToolDef, defineTool, resolveClusterId } from './mcp-tool.util';

const clusterArg = { clusterId: z.string().optional() };
const path = (id: string) => `/infrastructure/clusters/${enc(id)}/name-servers`;

export const NAME_SERVERS_TOOLS: ToolDef[] = [
  defineTool({
    name: 'cluster_name_servers',
    routes: ['GET /infrastructure/clusters/:clusterId/name-servers'],
    description:
      'Who a cluster asks when its servers and applications look up a name, and whether each server gets an answer: the first thing to read when images do not download, names are not found or certificates wait. `choice` is what the cluster is set to, `servers` what each server reports (`follows: false` when it uses others), `change` the last change or the one under way, `whyNot` why they cannot be changed now.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: clusterArg,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(path(id));
    },
  }),
  defineTool({
    name: 'cluster_name_servers_set',
    routes: ['PUT /infrastructure/clusters/:clusterId/name-servers'],
    description:
      "Change who a cluster asks for names. Takes the whole list, so read cluster_name_servers first and send the ones to keep too. Every new one is tried from every server first and nothing changes if it does not answer; then servers change one at a time, nothing restarts, and they go back by themselves if names stop being found. Whoever runs a name server sees which names the cluster looks up, and a company's or a provider's can make certificates for new addresses wait up to an hour: say both. THIS ASKS A PERSON: it passes through Flui's approval cycle when an agent calls it; stop and tell the user what was asked for. Once they allow it Flui does it by itself: read the outcome with `request_get`, do not call again.",
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      source: z
        .enum(['addresses', 'provider'])
        .describe(
          "addresses: the ones in servers. provider: the ones each server's provider gives it.",
        ),
      servers: z
        .array(z.string())
        .max(MOST_NAME_SERVERS)
        .optional()
        .describe('IPv4 addresses, in the order they are asked.'),
    },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.put(path(id), {
        source: args.source,
        ...(args.source === 'addresses' ? { servers: args.servers ?? [] } : {}),
      });
    },
  }),
];
