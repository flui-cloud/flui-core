import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { ApiError } from '../api-client';
import { InstallationApi } from './installation';

export interface Seen {
  path: string;
  headers: IncomingMessage['headers'];
  body: { id: number; method: string; params: Record<string, any> };
}

export type Responder = (seen: Seen) => {
  status?: number;
  sse?: boolean;
  body: unknown;
};

export const TOOLS = [
  {
    name: 'app_status',
    description: 'status',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  { name: 'app_list', description: 'list', inputSchema: { type: 'object' } },
];

export const KEYS: Record<string, string> = {
  prod: 'flui_prod_secret_key',
  stg: 'flui_stg_secret_key',
};

export function standard(name: string): Responder {
  return (seen) => {
    const auth = seen.headers.authorization;
    if (!Object.values(KEYS).some((k) => auth === `Bearer ${k}`)) {
      return {
        status: 401,
        body: { statusCode: 401, message: 'Invalid or revoked API key' },
      };
    }
    if (seen.body.method === 'tools/list') {
      return {
        body: {
          jsonrpc: '2.0',
          id: seen.body.id,
          result: {
            tools: TOOLS,
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            _meta: {
              'io.modelcontextprotocol/serverInfo': {
                name: 'flui',
                version: '1',
              },
            },
          },
        },
      };
    }
    return {
      body: {
        jsonrpc: '2.0',
        id: seen.body.id,
        result: {
          resultType: 'complete',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                on: name,
                args: seen.body.params.arguments,
              }),
            },
          ],
        },
      },
    };
  };
}

export async function fakeInstallation(
  respond: Responder,
): Promise<{ server: Server; url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const entry: Seen = {
        path: req.url ?? '',
        headers: req.headers,
        body: JSON.parse(raw),
      };
      seen.push(entry);
      const answer = respond(entry);
      if (answer.sse) {
        res.writeHead(answer.status ?? 200, {
          'Content-Type': 'text/event-stream',
        });
        res.end(`event: message\ndata: ${JSON.stringify(answer.body)}\n\n`);
        return;
      }
      res.writeHead(answer.status ?? 200, {
        'Content-Type': 'application/json',
      });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}`, seen };
}

export const CLUSTERS: Record<string, Array<{ id: string; name: string }>> = {
  flui_prod_secret_key: [
    { id: 'c-edge', name: 'edge' },
    { id: 'c-main', name: 'main' },
  ],
  flui_stg_secret_key: [{ id: 'c-stg', name: 'staging-cluster' }],
};
export const APPS: Record<string, Array<{ id: string; name: string }>> = {
  'c-edge': [{ id: 'a-edge-shop', name: 'shop' }],
  'c-main': [{ id: 'a-main-shop', name: 'shop' }],
  'c-stg': [{ id: 'a-stg-shop', name: 'shop-staging' }],
};

export const fakeConnect =
  (record: (entry: { apiUrl: string; apiKey: string }) => void) =>
  (apiUrl: string, apiKey: string): InstallationApi => {
    record({ apiUrl, apiKey });
    const known = CLUSTERS[apiKey];
    return {
      me: async () => ({}),
      clusters: async () => {
        if (!known) throw new ApiError('Invalid or revoked API key', 401);
        return known;
      },
      apps: async (clusterId) => APPS[clusterId] ?? [],
      agentSkill: async () => ({ content: '' }),
    };
  };
