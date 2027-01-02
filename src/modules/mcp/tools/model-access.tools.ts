import { z } from 'zod';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { NO_MODELS_GIVEN } from '../../model-access/model-access.core';
import { McpApiError } from '../services/mcp-api.client';
import {
  coerceNumber,
  defineTool,
  resolveClusterId,
  ToolDef,
} from './mcp-tool.util';

const enc = encodeURIComponent;

const NO_AGENT_KEY =
  'Expect a refusal on an agent API key: `integration:manage` is carried by no `mcp:*` scope on purpose, because a connected provider is paid for by the whole installation. If it comes back CREDENTIAL_SCOPE_CEILING, give the person the command instead and stop rather than retrying:';

const NO_KEYS =
  'The key is never in what you read: Flui writes it into the variables of the application.';

const pathOf = (id: string) => `/applications/${enc(id)}/model-access`;

async function givenTo(
  api: { get: <T>(path: string) => Promise<T> },
  id: string,
): Promise<Record<string, unknown> | null> {
  try {
    return await api.get<Record<string, unknown>>(pathOf(id));
  } catch (error) {
    const none = error instanceof McpApiError && error.code === NO_MODELS_GIVEN;
    if (!none) throw error;
    return null;
  }
}

export const MODEL_ACCESS_TOOLS: ToolDef[] = [
  defineTool({
    name: 'cluster_models_list',
    routes: ['GET /model-access/clusters/:clusterId'],
    description: `The AI models the applications of a cluster can use, and which applications use some. Each source is a provider connected for the whole installation (what is asked leaves the cluster) or a model server running on the cluster (it does not). \`withheld\` names providers whose models are not offered because their key can also create and delete servers. The models a provider hosts itself (Hetzner Inference, OVHcloud AI Endpoints) are in beta: say so when the person picks one. Name a model exactly as it is written here. ${NO_AGENT_KEY} \`flui inference models\`.`,
    summary:
      'The AI models the applications of a cluster can use, where each one answers from, and which applications use some.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { clusterId: z.string().optional() },
    run: async (args, ctx) =>
      ctx.api.get(
        `/model-access/clusters/${enc(await resolveClusterId(ctx, args.clusterId))}`,
      ),
  }),
  defineTool({
    name: 'app_models_get',
    routes: [
      'GET /applications/:appId/model-access',
      'GET /applications/:appId/model-access/usage',
    ],
    description: `The AI models an application was given, its limits, the names of the variables it reads them from, and what it used of each model in the last days (requests and tokens, never what was asked or answered). \`usedThisMonth\` is what counts against its monthly limit, until \`monthEndsAt\`. \`state: waiting\` means the gateway is still being installed or told. Counts arrive with about a minute of delay. ${NO_KEYS}`,
    summary:
      'The AI models an application was given, its limits, its variables and what it used of each.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      id: z.string(),
      days: coerceNumber(z.number().int().min(1).max(90)).optional(),
    },
    run: async (args, ctx) => {
      const access = await givenTo(ctx.api, args.id);
      if (!access) {
        return {
          models: [],
          note: 'This application was given no models. app_models_set gives it some.',
        };
      }
      return {
        ...access,
        usage: await ctx.api
          .get(`${pathOf(args.id)}/usage?days=${args.days ?? 30}`)
          .catch(() => 'not known: the gateway did not answer'),
      };
    },
  }),
  defineTool({
    name: 'app_models_set',
    routes: ['PUT /applications/:appId/model-access'],
    description: `Let an application use AI models, through an OpenAI-compatible address and a key of its own that work with these models only. Takes the place of the list it had; the key stays the same. The application reads the variables at its next start: call app_restart afterwards, once \`state\` is \`ready\`. When \`setIn\` is there the application reads no variable for them: after the restart the person writes the address and the key in that page, and sees them with \`flui inference allow <application> --show-key\`. The first time on a cluster Flui installs the model gateway, which takes a few minutes. Before asking, tell the person that what the application asks a provider leaves the cluster and is paid by the account of the installation, and suggest a monthly limit. Say only that the key works with these models: never that no personal data leaves. ${NO_KEYS} ${NO_AGENT_KEY} \`flui inference allow <application> --model <model>\`.`,
    summary:
      'Let an application use AI models through a key of its own that works with these models only, with limits if asked. It reads them at its next start.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      id: z.string(),
      models: z
        .array(z.string())
        .min(1)
        .max(50)
        .describe(
          'Every model it may use, written as cluster_models_list does. The first is the one it is told to use.',
        ),
      tokensPerMonth: coerceNumber(z.number().int().min(1000))
        .nullable()
        .optional()
        .describe(
          'Tokens in a calendar month, questions and answers together. Left out, the limit stays; null removes it.',
        ),
      requestsPerMinute: coerceNumber(z.number().int().min(1))
        .nullable()
        .optional()
        .describe('Left out, the limit stays; null removes it.'),
    },
    run: (args, ctx) =>
      ctx.api.put(pathOf(args.id), {
        models: args.models,
        tokensPerMonth: args.tokensPerMonth,
        requestsPerMinute: args.requestsPerMinute,
      }),
  }),
  defineTool({
    name: 'app_models_remove',
    routes: ['DELETE /applications/:appId/model-access'],
    description: `Take its AI models away from an application: its key stops working and the variables Flui wrote are removed. The application keeps running and its questions to a model fail from then on. ${NO_AGENT_KEY} \`flui inference deny <application>\`.`,
    summary:
      'Take its AI models away from an application: its key stops working and its variables are removed.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { id: z.string() },
    run: async (args, ctx) => {
      await ctx.api.delete(pathOf(args.id));
      return { removed: true };
    },
  }),
];
