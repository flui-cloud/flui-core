import { z } from 'zod';
import type { ChatTool } from '../assistant/interfaces/chat-completion';
import { oneLine } from '../inbox/inbox.core';
import { MCP_SCOPE, McpScope } from '../mcp/constants/mcp-scopes';
import type { ToolDef } from '../mcp/tools/mcp-tool.util';
import { findTool, toOpenAiTool } from '../mcp/tools/tool-registry';
import { untrusted, untrustedDeep } from '../mcp/tools/untrusted-text';

interface OperatorRead {
  tool: string;
  /** What a person reads on the run. */
  label: string;
  /** The argument that names the application. */
  subject: 'id' | 'applicationId';
}

/** What an Operator may look at, chosen by hand: always the application the problem is on. */
export const OPERATOR_READS: readonly OperatorRead[] = [
  { tool: 'app_get', label: 'The application', subject: 'id' },
  { tool: 'app_status', label: 'Its copies', subject: 'id' },
  { tool: 'app_debug', label: 'Why it stopped', subject: 'id' },
  { tool: 'app_logs', label: 'Its logs', subject: 'applicationId' },
  { tool: 'app_events', label: 'What changed', subject: 'id' },
  { tool: 'app_releases', label: 'Its releases', subject: 'id' },
  { tool: 'app_metrics', label: 'CPU and memory', subject: 'id' },
  { tool: 'app_traffic', label: 'Its traffic', subject: 'id' },
  { tool: 'app_alerts', label: 'Its alerts', subject: 'id' },
  { tool: 'app_health_checks', label: 'Its health checks', subject: 'id' },
  { tool: 'app_capacity_advice', label: 'Whether it has room', subject: 'id' },
  { tool: 'app_resource_proposal', label: 'Memory advice', subject: 'id' },
];

export interface OperatorAction {
  name: string;
  label: string;
  tools: readonly string[];
}

/** The changes an Operator may ask for. Nothing that removes, publishes or sets a secret. */
export const OPERATOR_ACTIONS: readonly OperatorAction[] = [
  { name: 'restart', label: 'Restart', tools: ['app_restart'] },
  { name: 'start', label: 'Start again', tools: ['app_start'] },
  { name: 'copies', label: 'Change copies', tools: ['app_scale'] },
  { name: 'rollback', label: 'Go back a release', tools: ['app_rollback'] },
  {
    name: 'memory',
    label: 'Give it more memory',
    tools: ['app_crash_apply', 'app_resource_proposal_apply'],
  },
];

export const FINISH_TOOL = 'finish';

const HEADLINE_MAX = 90;
const TEXT_MAX = 300;
const RESULT_TEXT_MAX = 400;
const LOG_LINES = 60;
const LOG_LINE_MAX = 240;

const reads = new Map(OPERATOR_READS.map((read) => [read.tool, read]));

export function readOf(tool: string): OperatorRead | undefined {
  return reads.get(tool);
}

export function actionOf(
  tool: string,
  allowed: readonly string[],
): OperatorAction | undefined {
  return OPERATOR_ACTIONS.find(
    (action) => allowed.includes(action.name) && action.tools.includes(tool),
  );
}

export function isOperatorAction(name: string): boolean {
  return OPERATOR_ACTIONS.some((action) => action.name === name);
}

/** What the key of an Operator carries, which its actions decide. */
export function scopesFor(actions: readonly string[]): McpScope[] {
  return [
    MCP_SCOPE.APP_READ,
    MCP_SCOPE.OBS_READ,
    ...(actions.length ? [MCP_SCOPE.APP_WRITE] : []),
  ];
}

const WHY = {
  headline: {
    type: 'string',
    description: `What is going on, in one line of at most ${HEADLINE_MAX} characters.`,
  },
  cause: {
    type: 'string',
    description: `The cause, from what you read, in one or two short sentences. Say it when you are not sure.`,
  },
};

const FINISH: ChatTool = {
  type: 'function',
  function: {
    name: FINISH_TOOL,
    description:
      'End here, without asking for a change. Call it as soon as you know enough.',
    parameters: {
      type: 'object',
      properties: {
        ...WHY,
        verdict: {
          type: 'string',
          enum: ['nothing_to_do', 'needs_person'],
          description:
            'nothing_to_do when it is over or harmless; needs_person when somebody has to act and you may not.',
        },
        advice: {
          type: 'string',
          description: 'What the person should do, in one short sentence.',
        },
      },
      required: ['headline', 'cause', 'verdict'],
      additionalProperties: false,
    },
  },
};

export function toolsFor(actions: readonly string[]): ChatTool[] {
  const looking = OPERATOR_READS.map((read) => findTool(read.tool))
    .filter((def): def is ToolDef => !!def)
    .map((def) => {
      const tool = toOpenAiTool(def, true);
      return def.name === 'app_logs' ? withLines(tool) : tool;
    });
  const changing = OPERATOR_ACTIONS.filter((a) => actions.includes(a.name))
    .flatMap((a) => a.tools.map((tool) => findTool(tool)))
    .filter((def): def is ToolDef => !!def)
    .map((def) => withReasons(toOpenAiTool(def, true)));
  return [...looking, ...changing, FINISH];
}

/** Elsewhere the lines are shown to a person and the model gets a count; here nobody is looking. */
function withLines(tool: ChatTool): ChatTool {
  return {
    ...tool,
    function: {
      ...tool.function,
      description: `The last ${LOG_LINES} lines the application wrote, newest last. Narrow them with \`level\`, \`search\` or \`since\` ("15m", "1h").`,
    },
  };
}

/** A change comes with its reasons: the person who answers reads them. */
function withReasons(tool: ChatTool): ChatTool {
  const parameters = tool.function.parameters as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  return {
    ...tool,
    function: {
      ...tool.function,
      description: `Ask for this change, and end. ${tool.function.description}`,
      parameters: {
        ...parameters,
        properties: { ...parameters.properties, ...WHY },
        required: [...(parameters.required ?? []), 'headline', 'cause'],
      },
    },
  };
}

const said = (max: number) =>
  z
    .string()
    .transform((text) => plain(text, max))
    .nullish()
    .catch(null);

export const REASONS = z.object({
  headline: said(HEADLINE_MAX),
  cause: said(TEXT_MAX),
  advice: said(TEXT_MAX),
  verdict: z.enum(['nothing_to_do', 'needs_person']).catch('needs_person'),
});

const LINK = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;

/** Words of a model that a person will read: one line, no address to follow. */
export function plain(text: string, max: number): string | null {
  const line = text.replace(LINK, '').replace(/\s+/g, ' ').trim();
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** What a result says to the model. Logs are shortened to their last lines rather than left out. */
export function viewOf(def: ToolDef, data: unknown): unknown {
  if (def.name === 'app_logs') return lastLines(data);
  return untrustedDeep(
    def.forModel ? def.forModel(data) : data,
    RESULT_TEXT_MAX,
  );
}

function lastLines(data: unknown): unknown {
  const { logs } = (data ?? {}) as {
    logs?: Array<{ timestamp?: string; level?: string; message?: string }>;
  };
  const lines = [...(Array.isArray(logs) ? logs : [])].sort((a, b) =>
    String(a.timestamp).localeCompare(String(b.timestamp)),
  );
  return {
    count: lines.length,
    last: lines
      .slice(-LOG_LINES)
      .map((line) =>
        [
          line.timestamp,
          line.level,
          untrusted(oneLine(line.message, LOG_LINE_MAX), LOG_LINE_MAX),
        ]
          .filter(Boolean)
          .join(' '),
      ),
  };
}
