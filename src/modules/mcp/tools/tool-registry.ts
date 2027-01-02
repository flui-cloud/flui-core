import { z } from 'zod';
import { ChatTool } from '../../assistant/interfaces/chat-completion';
import { ToolDef, toolInputSchema } from './mcp-tool.util';
import { ONBOARDING_TOOLS } from './onboarding.tools';
import { CATALOG_TOOLS } from './catalog.tools';
import { SPEC_TOOLS } from './spec.tools';
import { APPLICATION_TOOLS } from './application.tools';
import { OBSERVABILITY_TOOLS } from './observability.tools';
import { INFRASTRUCTURE_TOOLS } from './infrastructure.tools';
import { DNS_TOOLS } from './dns.tools';
import { REPO_TOOLS } from './repo.tools';
import { BACKUP_TOOLS } from './backup.tools';
import { MIGRATION_TOOLS } from './migration.tools';
import { CRON_TOOLS } from './cron.tools';
import { GATEWAY_TOOLS } from './gateway.tools';
import { IDENTITY_TOOLS } from './identity.tools';
import { MESSAGING_TOOLS } from './messaging.tools';
import { DB_SESSIONS_TOOLS } from './db-sessions.tools';
import { MAIL_TOOLS } from './mail.tools';
import { VARIABLE_TOOLS } from './variables.tools';
import { CREDENTIAL_HANDOVER_TOOLS } from './credential-handover.tools';
import { IAM_TOOLS } from './iam.tools';
import { OPERATING_CONTEXT_TOOLS } from './operating-context.tools';
import { SELF_SERVICE_TOOLS } from './self-service.tools';
import { INFRASTRUCTURE_OPERATION_TOOLS } from './infrastructure-operations.tools';
import { NAME_SERVERS_TOOLS } from './name-servers.tools';
import { SERVER_ISOLATION_TOOLS } from './server-isolation.tools';
import { SCALING_TOOLS } from './scaling.tools';
import { MODEL_ACCESS_TOOLS } from './model-access.tools';
import { STACK_COPY_TOOLS } from './stack-copy.tools';
import { STACK_PREVIEW_TOOLS } from './stack-preview.tools';
import { STACK_TOOLS } from './stack.tools';
import { TOPOLOGY_TOOLS } from './topology.tools';
import { REQUEST_TOOLS } from './request.tools';
import { INBOX_TOOLS } from './inbox.tools';
import { PROBLEM_TOOLS } from './problem.tools';
import { LOG_TOOLS } from './log.tools';
import { OPERATOR_TOOLS } from './operator.tools';
import { WORKSPACE_TOOLS } from './workspace.tools';
import { PLATFORM_UPDATE_TOOLS } from './platform-update.tools';

/**
 * The single source of truth for Flui tools. Consumed by the MCP server (external
 * agents) and the Flui Assistant agent loop (in-process). A tool is written once.
 */
export const ALL_TOOLS: ToolDef[] = [
  // First on purpose, both of them. `tools/list` is served in declaration
  // order: `get_started` is how an agent learns to operate Flui at all, and
  // has to come before `operating_context_read`, which is what THIS
  // installation's own people have said about running it — the general
  // instructions before the specific notes.
  ...ONBOARDING_TOOLS,
  ...OPERATING_CONTEXT_TOOLS,
  ...REQUEST_TOOLS,
  ...INBOX_TOOLS,
  ...PROBLEM_TOOLS,
  ...LOG_TOOLS,
  ...OPERATOR_TOOLS,
  ...WORKSPACE_TOOLS,
  ...CATALOG_TOOLS,
  ...SPEC_TOOLS,
  ...INFRASTRUCTURE_TOOLS,
  ...TOPOLOGY_TOOLS,
  ...INFRASTRUCTURE_OPERATION_TOOLS,
  ...NAME_SERVERS_TOOLS,
  ...SERVER_ISOLATION_TOOLS,
  ...SCALING_TOOLS,
  ...PLATFORM_UPDATE_TOOLS,
  ...DNS_TOOLS,
  ...APPLICATION_TOOLS,
  ...MODEL_ACCESS_TOOLS,
  ...STACK_TOOLS,
  ...STACK_COPY_TOOLS,
  ...STACK_PREVIEW_TOOLS,
  ...OBSERVABILITY_TOOLS,
  ...SELF_SERVICE_TOOLS,
  ...REPO_TOOLS,
  ...BACKUP_TOOLS,
  ...DB_SESSIONS_TOOLS,
  ...MIGRATION_TOOLS,
  ...CRON_TOOLS,
  ...GATEWAY_TOOLS,
  ...IDENTITY_TOOLS,
  ...MESSAGING_TOOLS,
  ...MAIL_TOOLS,
  ...VARIABLE_TOOLS,
  ...CREDENTIAL_HANDOVER_TOOLS,
  ...IAM_TOOLS,
];

export function findTool(name: string): ToolDef | undefined {
  return ALL_TOOLS.find((t) => t.name === name);
}

// zod v4 emits JSON Schema keywords that OpenAI's function-schema validator rejects
// (it 400s the whole request, while Scaleway/Mistral tolerate them): a top-level
// "$schema", and "propertyNames" from z.record(). Strip them at any depth so one tool
// list works across every provider — "additionalProperties" stays, expressing the dict.
const UNSUPPORTED_SCHEMA_KEYS = ['$schema', 'propertyNames'];

function sanitizeToolSchema(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(sanitizeToolSchema);
    return;
  }
  if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    for (const key of UNSUPPORTED_SCHEMA_KEYS) delete obj[key];
    for (const value of Object.values(obj)) sanitizeToolSchema(value);
  }
}

const ASSISTANT_DESCRIPTION_CHARS = 320;

/** What the dashboard assistant's model reads about a tool: its summary, or the description cut short. */
export function assistantDescription(def: ToolDef): string {
  if (def.summary) return def.summary;
  const text = def.description;
  if (text.length <= ASSISTANT_DESCRIPTION_CHARS) return text;
  const head = text.slice(0, ASSISTANT_DESCRIPTION_CHARS);
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('.\n'));
  return end > ASSISTANT_DESCRIPTION_CHARS / 3
    ? head.slice(0, end + 1)
    : `${head.trimEnd()}…`;
}

/**
 * OpenAI function-calling schema for a tool, as the dashboard assistant offers
 * it (parameters = JSON Schema from zod). `brief` swaps the description for the
 * short one. Not used by MCP, which registers the full description itself.
 */
export function toOpenAiTool(def: ToolDef, brief = false): ChatTool {
  const parameters = z.toJSONSchema(toolInputSchema(def.inputSchema)) as Record<
    string,
    unknown
  >;
  sanitizeToolSchema(parameters);
  return {
    type: 'function',
    function: {
      name: def.name,
      description: brief ? assistantDescription(def) : def.description,
      parameters,
    },
  };
}
