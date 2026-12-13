import { PassThrough } from 'node:stream';
import { FoundLink, ProfileSource } from './link-file';
import {
  APPS,
  KEYS,
  fakeConnect,
  fakeInstallation,
  standard,
} from './mcp-proxy.fixtures';
import { ENVIRONMENTS_TOOL, McpProxy } from './mcp-proxy';
import { localProxySource } from './mcp-local-source';
import { serveStdio } from './mcp-stdio';
import { ProxySource } from './mcp-types';

describe('flui mcp proxy', () => {
  let production: Awaited<ReturnType<typeof fakeInstallation>>;
  let staging: Awaited<ReturnType<typeof fakeInstallation>>;
  let urls: Record<string, string | null>;
  let keys: Record<string, string>;
  let connected: Array<{ apiUrl: string; apiKey: string }>;

  const connect = fakeConnect((entry) => connected.push(entry));

  const link = (): FoundLink => ({
    root: '/repo',
    file: '/repo/.flui/link.json',
    local: false,
    link: {
      version: 1,
      default: 'production',
      environments: {
        production: {
          installation: production.url,
          app: 'shop',
          cluster: 'main',
        },
        staging: { installation: `${staging.url}/`, app: 'shop-staging' },
        qa: { installation: 'https://qa.example.eu', app: 'shop' },
      },
    },
  });

  const profiles = (): ProfileSource => ({
    list: () => Object.keys(urls),
    apiUrlOf: (p) => urls[p] ?? null,
    hasKey: (p) => !!keys[p],
    active: () => 'prod',
  });

  const proxy = () =>
    new McpProxy(
      localProxySource('/repo', {
        find: () => link(),
        profiles: profiles(),
        connect,
        readKey: async (p) =>
          keys[p]
            ? { ok: true, key: keys[p] }
            : {
                ok: false,
                problem: `Profile "${p}" holds no API key.`,
                fix: `flui auth login --profile ${p}`,
              },
      }),
      { version: '9.9.9' },
    );

  const call = (p: McpProxy, method: string, params?: unknown, id = 1) =>
    p.handle({ jsonrpc: '2.0', id, method, params }) as Promise<any>;

  beforeEach(async () => {
    production = await fakeInstallation(standard('production'));
    staging = await fakeInstallation(standard('staging'));
    urls = {
      prod: `${production.url}/api/v1`,
      stg: `${staging.url}/api/v1`,
    };
    keys = { ...KEYS };
    connected = [];
  });

  afterEach(async () => {
    await new Promise((r) => production.server.close(r));
    await new Promise((r) => staging.server.close(r));
  });

  it('answers a 2025 initialize itself, naming the linked environments', async () => {
    const reply = await call(proxy(), 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    });
    expect(reply.result.protocolVersion).toBe('2025-06-18');
    expect(reply.result.serverInfo).toEqual({ name: 'flui', version: '9.9.9' });
    expect(reply.result.capabilities).toEqual({
      tools: { listChanged: false },
    });
    expect(reply.result.instructions).toContain(
      'production, staging, qa (default production)',
    );
    expect(production.seen).toHaveLength(0);
  });

  it('lists the default installation tools as a 2026-07-28 client, each gaining environment', async () => {
    const reply = await call(proxy(), 'tools/list');

    expect(production.seen).toHaveLength(1);
    const [seen] = production.seen;
    expect(seen.path).toBe('/api/v1/mcp');
    expect(seen.headers.authorization).toBe(`Bearer ${KEYS.prod}`);
    expect(seen.headers['mcp-protocol-version']).toBe('2026-07-28');
    expect(seen.headers['mcp-method']).toBe('tools/list');
    expect(seen.body.params._meta).toEqual({
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    });

    const tools = reply.result.tools;
    expect(tools.map((t: any) => t.name)).toEqual([
      'app_status',
      'app_list',
      ENVIRONMENTS_TOOL,
    ]);
    expect(tools[0].inputSchema.properties.environment).toEqual({
      type: 'string',
      enum: ['production', 'staging', 'qa'],
      description: expect.stringContaining('default: production'),
    });
    expect(tools[0].inputSchema.required).toEqual(['id']);
    expect(tools[0].inputSchema.additionalProperties).toBe(false);
    expect(tools[1].inputSchema.properties.environment.enum).toHaveLength(3);
    expect(reply.result.resultType).toBeUndefined();
    expect(reply.result.ttlMs).toBeUndefined();
    expect(reply.result._meta).toBeUndefined();
  });

  it('keeps the revision fields for a client that speaks 2026-07-28', async () => {
    const reply = await call(proxy(), 'tools/list', {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {
          elicitation: { url: {} },
        },
      },
    });
    expect(reply.result.resultType).toBe('complete');
    expect(
      production.seen[0].body.params._meta[
        'io.modelcontextprotocol/clientCapabilities'
      ],
    ).toEqual({
      elicitation: { url: {} },
    });
  });

  it('sends a call to the installation of the chosen environment with that profile key', async () => {
    const reply = await call(proxy(), 'tools/call', {
      name: 'app_status',
      arguments: { id: 'a1', environment: 'staging' },
    });

    expect(production.seen).toHaveLength(0);
    expect(staging.seen).toHaveLength(1);
    const [seen] = staging.seen;
    expect(seen.headers.authorization).toBe(`Bearer ${KEYS.stg}`);
    expect(seen.headers['mcp-name']).toBe('app_status');
    expect(seen.body.params.arguments).toEqual({ id: 'a1' });
    expect(JSON.parse(reply.result.content[0].text)).toEqual({
      on: 'staging',
      args: { id: 'a1' },
    });
  });

  it('uses the default environment when the call names none', async () => {
    await call(proxy(), 'tools/call', { name: 'app_list', arguments: {} });
    expect(production.seen).toHaveLength(1);
    expect(staging.seen).toHaveLength(0);
  });

  it('refuses an environment the repository does not link, without calling anything', async () => {
    const reply = await call(proxy(), 'tools/call', {
      name: 'app_list',
      arguments: { environment: 'prod' },
    });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain(
      'This repository links: production, staging, qa',
    );
    expect(production.seen).toHaveLength(0);
  });

  it('tells how to create the profile an environment lacks', async () => {
    const reply = await call(proxy(), 'tools/call', {
      name: 'app_list',
      arguments: { environment: 'qa' },
    });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain(
      'Fix: flui context create qa && FLUI_PROFILE=qa flui config set api-url https://qa.example.eu/api/v1 && flui auth login --profile qa',
    );
  });

  it('lists each environment with its profile, or the fix, in the local tool', async () => {
    delete keys.stg;
    const reply = await call(proxy(), 'tools/call', {
      name: ENVIRONMENTS_TOOL,
      arguments: {},
    });
    const payload = JSON.parse(reply.result.content[0].text);
    expect(payload.linked).toBe(true);
    expect(payload.default).toBe('production');
    expect(payload.environments).toEqual([
      expect.objectContaining({
        name: 'production',
        app: 'shop',
        profile: 'prod',
        ready: true,
        isDefault: true,
        cluster: 'main',
        clusterId: 'c-main',
        appId: 'a-main-shop',
      }),
      expect.objectContaining({
        name: 'staging',
        app: 'shop-staging',
        profile: 'stg',
        ready: false,
        fix: 'flui auth login --profile stg',
      }),
      expect.objectContaining({ name: 'qa', profile: null, ready: false }),
    ]);
    expect(production.seen).toHaveLength(0);
  });

  it('finds each environment app and cluster once, on the pinned cluster when the link names one', async () => {
    const p = proxy();
    const ask = () =>
      call(p, 'tools/call', { name: ENVIRONMENTS_TOOL, arguments: {} }).then(
        (reply) => JSON.parse(reply.result.content[0].text).environments,
      );
    const first = await ask();
    expect(first[0]).toEqual(
      expect.objectContaining({ clusterId: 'c-main', appId: 'a-main-shop' }),
    );
    expect(first[1]).toEqual(
      expect.objectContaining({
        cluster: 'staging-cluster',
        clusterId: 'c-stg',
        appId: 'a-stg-shop',
        ready: true,
      }),
    );
    expect(first[2].appId).toBeUndefined();
    await ask();
    expect(connected).toEqual([
      { apiUrl: urls.prod, apiKey: KEYS.prod },
      { apiUrl: urls.stg, apiKey: KEYS.stg },
    ]);
  });

  it('says how to fix an environment whose app cannot be found, and asks again next time', async () => {
    const shop = APPS['c-main'];
    APPS['c-main'] = [];
    try {
      const p = proxy();
      const reply = await call(p, 'tools/call', {
        name: ENVIRONMENTS_TOOL,
        arguments: {},
      });
      const [production] = JSON.parse(
        reply.result.content[0].text,
      ).environments;
      expect(production).toEqual(
        expect.objectContaining({
          ready: false,
          problem: 'No application "shop" is visible to profile "prod".',
          fix: 'flui app list --env production, then flui link again',
        }),
      );
      APPS['c-main'] = shop;
      const again = await call(p, 'tools/call', {
        name: ENVIRONMENTS_TOOL,
        arguments: {},
      });
      expect(
        JSON.parse(again.result.content[0].text).environments[0].appId,
      ).toBe('a-main-shop');
    } finally {
      APPS['c-main'] = shop;
    }
  });

  it('turns a refused key into a fix, and never writes a key to its output', async () => {
    keys.prod = 'flui_revoked_key';
    const input = new PassThrough();
    const output = new PassThrough();
    let written = '';
    output.on('data', (c) => (written += c));
    const served = serveStdio(proxy(), input, output);

    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`,
    );
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'app_list', arguments: {} } })}\n`,
    );
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    );
    input.end();
    await served;

    const replies = written
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(replies).toHaveLength(2);
    const list = replies.find((r) => r.id === 1);
    expect(list.result.tools.map((t: any) => t.name)).toEqual([
      ENVIRONMENTS_TOOL,
    ]);
    expect(list.result.tools[0].description).toContain(
      'Invalid or revoked API key (HTTP 401)',
    );
    const failed = replies.find((r) => r.id === 2);
    expect(failed.result.isError).toBe(true);
    expect(failed.result.content[0].text).toContain(
      'Fix: flui auth login --profile prod',
    );
    expect(written).not.toContain('flui_revoked_key');
    expect(written).not.toContain(KEYS.stg);
  });

  it('reads an answer that comes back as an event stream', async () => {
    await new Promise((r) => production.server.close(r));
    const base = standard('production');
    production = await fakeInstallation((seen) => ({
      ...base(seen),
      sse: true,
    }));
    urls.prod = `${production.url}/api/v1`;
    const reply = await call(proxy(), 'tools/call', {
      name: 'app_list',
      arguments: {},
    });
    expect(JSON.parse(reply.result.content[0].text).on).toBe('production');
  });

  it('relays a call waiting for a person in words to a 2025 client', async () => {
    await new Promise((r) => production.server.close(r));
    production = await fakeInstallation((seen) => ({
      body: {
        jsonrpc: '2.0',
        id: seen.body.id,
        result: {
          resultType: 'input_required',
          inputRequests: {
            value: {
              method: 'elicitation/create',
              params: { message: 'Value for DB_PASSWORD' },
            },
          },
        },
      },
    }));
    urls.prod = `${production.url}/api/v1`;
    const reply = await call(proxy(), 'tools/call', {
      name: 'app_variable_request',
      arguments: {},
    });
    expect(reply.result.resultType).toBeUndefined();
    expect(reply.result.content[0].text).toContain('Value for DB_PASSWORD');
  });

  it('passes a protocol error from the installation through', async () => {
    await new Promise((r) => production.server.close(r));
    production = await fakeInstallation((seen) => ({
      body: {
        jsonrpc: '2.0',
        id: seen.body.id,
        error: { code: -32602, message: 'Tool nope not found' },
      },
    }));
    urls.prod = `${production.url}/api/v1`;
    const reply = await call(
      proxy(),
      'tools/call',
      { name: 'nope', arguments: {} },
      7,
    );
    expect(reply).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32602, message: 'Tool nope not found' },
    });
  });

  it('works on the active profile alone when the repository is not linked', async () => {
    const source: ProxySource = {
      environments: () => null,
      unlinked: () => ({ profile: 'prod', apiUrl: urls.prod }),
      target: async (environment) => {
        expect(environment).toBeNull();
        return {
          apiUrl: urls.prod as string,
          apiKey: KEYS.prod,
          profile: 'prod',
          environment: null,
        };
      },
      locate: () => Promise.reject(new Error('not linked')),
    };
    const p = new McpProxy(source, { version: '1' });
    const list = await call(p, 'tools/list');
    expect(
      list.result.tools[0].inputSchema.properties.environment,
    ).toBeUndefined();
    const refused = await call(p, 'tools/call', {
      name: 'app_list',
      arguments: { environment: 'staging' },
    });
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain('not linked');
    const local = await call(p, 'tools/call', { name: ENVIRONMENTS_TOOL });
    expect(JSON.parse(local.result.content[0].text)).toEqual(
      expect.objectContaining({ linked: false, profile: 'prod' }),
    );
  });

  it('answers unknown methods and malformed lines as JSON-RPC errors', async () => {
    const p = proxy();
    expect((await call(p, 'resources/list')).error.code).toBe(-32601);
    const input = new PassThrough();
    const output = new PassThrough();
    let written = '';
    output.on('data', (c) => (written += c));
    const served = serveStdio(p, input, output);
    input.end('not json\n');
    await served;
    expect(JSON.parse(written)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
  });
});
