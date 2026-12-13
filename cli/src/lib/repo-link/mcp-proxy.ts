import {
  CAPABILITIES_KEY,
  CHECK_HINT,
  EnvironmentStatus,
  Json,
  LEGACY_REVISIONS,
  LinkedEnvironments,
  MODERN_REVISION,
  McpTarget,
  ProxySource,
  SERVER_INFO_KEY,
  TargetError,
  VERSION_KEY,
  isRecord,
  messageOf,
} from './mcp-types';
import {
  UpstreamAnswer,
  UpstreamPost,
  axiosPost,
  httpMessage,
  rpcReply,
} from './mcp-upstream';
import { failure, finishResult, toolText } from './mcp-results';
import { AppPlace } from './installation';

export const ENVIRONMENTS_TOOL = 'flui_environments';

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

function invalidRequest(message: unknown): unknown {
  if (isRecord(message) && ('result' in message || 'error' in message)) {
    return null;
  }
  return {
    jsonrpc: '2.0',
    id: isRecord(message) ? (message.id ?? null) : null,
    error: { code: -32600, message: 'Invalid request' },
  };
}

function errorReply(id: unknown, error: unknown): unknown {
  const rpc =
    error instanceof RpcError
      ? error
      : new RpcError(-32603, messageOf(error, 'Internal error'));
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: rpc.code,
      message: rpc.message,
      ...(rpc.data === undefined ? {} : { data: rpc.data }),
    },
  };
}

export interface McpProxyOptions {
  version: string;
  post?: UpstreamPost;
}

export class McpProxy {
  private readonly post: UpstreamPost;
  private readonly places = new Map<string, Promise<AppPlace>>();
  private nextId = 1;

  constructor(
    private readonly source: ProxySource,
    private readonly options: McpProxyOptions,
  ) {
    this.post = options.post ?? axiosPost;
  }

  async handle(message: unknown): Promise<unknown> {
    if (Array.isArray(message)) return this.handleBatch(message);
    if (!isRecord(message) || typeof message.method !== 'string') {
      return invalidRequest(message);
    }
    if (message.id === undefined || message.id === null) return null;

    const params = isRecord(message.params) ? message.params : {};
    const envelope = isRecord(params._meta) ? params._meta : {};
    const modern = envelope[VERSION_KEY] === MODERN_REVISION;
    try {
      const result = await this.dispatch(message.method, params, envelope);
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: message.method.startsWith('tools/')
          ? finishResult(result, modern)
          : result,
      };
    } catch (error) {
      return errorReply(message.id, error);
    }
  }

  private async handleBatch(messages: unknown[]): Promise<unknown> {
    const replies = (
      await Promise.all(messages.map((m) => this.handle(m)))
    ).filter(Boolean);
    return replies.length ? replies : null;
  }

  private dispatch(
    method: string,
    params: Json,
    envelope: Json,
  ): Promise<Json> | Json {
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      case 'ping':
        return {};
      case 'server/discover':
        return {
          supportedVersions: [MODERN_REVISION],
          capabilities: { tools: { listChanged: false } },
          instructions: this.instructions(),
          _meta: { [SERVER_INFO_KEY]: this.serverInfo() },
        };
      case 'tools/list':
        return this.listTools(params, envelope);
      case 'tools/call':
        return this.callTool(params, envelope);
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  private serverInfo(): Json {
    return { name: 'flui', version: this.options.version };
  }

  private initialize(params: Json): Json {
    const asked = params.protocolVersion;
    const protocolVersion =
      typeof asked === 'string' && LEGACY_REVISIONS.includes(asked)
        ? asked
        : LEGACY_REVISIONS[0];
    return {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: this.serverInfo(),
      instructions: this.instructions(),
    };
  }

  private linked(): LinkedEnvironments | null {
    return this.source.environments();
  }

  private instructions(): string {
    const keys =
      "API keys stay in the developer's Flui CLI profiles: never ask for, print or store one.";
    let linked: LinkedEnvironments | null;
    try {
      linked = this.linked();
    } catch (error) {
      return `${(error as Error).message} ${CHECK_HINT} ${keys}`;
    }
    if (!linked) {
      const { profile } = this.source.unlinked();
      return (
        `Tools of the Flui installation of the active CLI profile ("${profile}"). ` +
        `This repository is not linked to Flui; \`flui link\` names its environments. ${keys}`
      );
    }
    const names = linked.list.map((e) => e.name).join(', ');
    return (
      `Tools of the Flui installations this repository's application runs on. ` +
      `Every Flui tool takes an optional "environment" argument: ${names} (default ${linked.default}). ` +
      `Call ${ENVIRONMENTS_TOOL} first: it gives each environment's appId and clusterId, to pass as ` +
      `"id" or "applicationId" and "clusterId", and the command that fixes an environment this machine cannot reach. ${keys}`
    );
  }

  private environmentsTool(note?: string): Json {
    const base =
      'Which Flui installation, cluster and application each environment of this repository uses, ' +
      'with the appId and clusterId the other tools take, and whether this machine can reach it. ' +
      'For an environment it cannot reach, it gives the exact command the developer runs to fix it.';
    return {
      name: ENVIRONMENTS_TOOL,
      description: note ? `${base}\n\nRight now: ${note}` : base,
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    };
  }

  private withEnvironment(
    tool: unknown,
    linked: LinkedEnvironments | null,
  ): unknown {
    if (!linked || !isRecord(tool)) return tool;
    const schema = isRecord(tool.inputSchema)
      ? tool.inputSchema
      : { type: 'object' };
    const properties = isRecord(schema.properties) ? schema.properties : {};
    return {
      ...tool,
      inputSchema: {
        ...schema,
        type: schema.type ?? 'object',
        properties: {
          ...properties,
          environment: {
            type: 'string',
            enum: linked.list.map((e) => e.name),
            description: `Which environment of this repository to act on (default: ${linked.default}). ${ENVIRONMENTS_TOOL} gives its appId and clusterId.`,
          },
        },
      },
    };
  }

  private async listTools(params: Json, envelope: Json): Promise<Json> {
    let linked: LinkedEnvironments | null;
    try {
      linked = this.linked();
    } catch (error) {
      return { tools: [this.environmentsTool((error as Error).message)] };
    }
    const cursor =
      typeof params.cursor === 'string' ? params.cursor : undefined;
    let reply: Json;
    try {
      const target = await this.source.target(linked ? linked.default : null);
      reply = await this.forward(
        target,
        'tools/list',
        cursor ? { cursor } : {},
        envelope,
      );
    } catch (error) {
      if (!(error instanceof TargetError)) throw error;
      const fix = error.fix ? ` Fix: ${error.fix}` : '';
      return {
        tools: [
          this.environmentsTool(
            `Flui tools could not be listed. ${error.problem}${fix}`,
          ),
        ],
      };
    }
    if (isRecord(reply.error)) {
      return {
        tools: [
          this.environmentsTool(
            `Flui tools could not be listed: ${messageOf(reply.error, 'error')}`,
          ),
        ],
      };
    }
    const result = isRecord(reply.result) ? reply.result : {};
    const tools = Array.isArray(result.tools) ? result.tools : [];
    const proxied = tools.map((tool) => this.withEnvironment(tool, linked));
    return {
      ...result,
      tools: cursor ? proxied : [...proxied, this.environmentsTool()],
    };
  }

  private async callTool(params: Json, envelope: Json): Promise<Json> {
    const name = params.name;
    if (typeof name !== 'string' || !name) {
      throw new RpcError(-32602, 'tools/call needs a tool name');
    }
    if (name === ENVIRONMENTS_TOOL) return this.describeEnvironments();

    let linked: LinkedEnvironments | null;
    try {
      linked = this.linked();
    } catch (error) {
      return failure(new TargetError((error as Error).message, 'flui link'));
    }
    const args = isRecord(params.arguments) ? { ...params.arguments } : {};
    const requested = args.environment;
    delete args.environment;

    let environment: string | null = null;
    if (linked) {
      const names = linked.list.map((e) => e.name);
      const chosen = requested ?? linked.default;
      if (typeof chosen !== 'string' || !names.includes(chosen)) {
        return failure(
          new TargetError(
            `Unknown environment ${JSON.stringify(requested)}. This repository links: ${names.join(', ')}.`,
          ),
        );
      }
      environment = chosen;
    } else if (requested !== undefined) {
      const { profile } = this.source.unlinked();
      return failure(
        new TargetError(
          `This repository is not linked to Flui, so it has no environment ${JSON.stringify(requested)}. ` +
            `Leave "environment" out to use the active profile ("${profile}").`,
          'flui link',
        ),
      );
    }

    const forwarded: Json = { ...params, arguments: args };
    delete forwarded._meta;
    try {
      const target = await this.source.target(environment);
      const reply = await this.forward(
        target,
        'tools/call',
        forwarded,
        envelope,
      );
      if (isRecord(reply.error)) {
        throw new RpcError(
          typeof reply.error.code === 'number' ? reply.error.code : -32603,
          messageOf(reply.error, 'error'),
          reply.error.data,
        );
      }
      return isRecord(reply.result) ? reply.result : {};
    } catch (error) {
      if (error instanceof TargetError) return failure(error);
      throw error;
    }
  }

  private place(environment: string): Promise<AppPlace> {
    let pending = this.places.get(environment);
    if (!pending) {
      pending = this.source.locate(environment);
      pending.catch(() => this.places.delete(environment));
      this.places.set(environment, pending);
    }
    return pending;
  }

  private async located(status: EnvironmentStatus): Promise<EnvironmentStatus> {
    if (!status.ready) return status;
    try {
      return { ...status, ...(await this.place(status.name)) };
    } catch (error) {
      if (!(error instanceof TargetError)) throw error;
      return {
        ...status,
        ready: false,
        problem: error.problem,
        ...(error.fix ? { fix: error.fix } : {}),
      };
    }
  }

  private async describeEnvironments(): Promise<Json> {
    let payload: Json;
    try {
      const linked = this.linked();
      if (linked) {
        payload = {
          linked: true,
          file: linked.file,
          default: linked.default,
          environments: await Promise.all(
            linked.list.map((status) => this.located(status)),
          ),
          check: 'flui link --check',
        };
      } else {
        const { profile, apiUrl } = this.source.unlinked();
        payload = {
          linked: false,
          profile,
          apiUrl,
          note: 'This repository is not linked to Flui (no .flui/link.local.json or .flui/link.json), so every tool acts on the installation of the active CLI profile. Deploying from it with `flui deploy`, or `flui link`, names its environments.',
        };
      }
    } catch (error) {
      payload = {
        linked: false,
        problem: (error as Error).message,
        fix: 'flui link',
      };
    }
    return toolText(JSON.stringify(payload, null, 2), false);
  }

  private async forward(
    target: McpTarget,
    method: string,
    params: Json,
    envelope: Json,
  ): Promise<Json> {
    const id = this.nextId++;
    const capabilities = isRecord(envelope[CAPABILITIES_KEY])
      ? envelope[CAPABILITIES_KEY]
      : {};
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          [VERSION_KEY]: MODERN_REVISION,
          [CAPABILITIES_KEY]: capabilities,
        },
      },
    });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': MODERN_REVISION,
      'Mcp-Method': method,
      Authorization: `Bearer ${target.apiKey}`,
    };
    if (method === 'tools/call' && typeof params.name === 'string') {
      headers['Mcp-Name'] = params.name;
    }
    const url = `${target.apiUrl}/mcp`;
    let answer: UpstreamAnswer;
    try {
      answer = await this.post(url, headers, body);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      throw new TargetError(
        `${url} did not answer (${code ?? (error as Error)?.message ?? 'no answer'}).`,
      );
    }
    const reply = rpcReply(answer, id);
    if (reply) return reply;
    if (answer.status === 401 || answer.status === 403) {
      throw new TargetError(
        `${target.apiUrl} refused the key of profile "${target.profile}": ${httpMessage(answer)}.`,
        `flui auth login --profile ${target.profile}`,
      );
    }
    throw new TargetError(
      `Unexpected answer from ${url}: ${httpMessage(answer)}.`,
    );
  }
}
