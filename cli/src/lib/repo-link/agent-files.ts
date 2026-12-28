import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { FileOutcome, isRecord, Json, readText, settle } from './repo-files';

import { hasVibeServer, removeVibeServer, setVibeServer } from './vibe-config';

export const SERVER_NAME = 'flui';
export const FLUI_SERVER = { command: 'flui', args: ['mcp'] };

export const AGENT_IDS = [
  'claude',
  'cursor',
  'codex',
  'antigravity',
  'gemini',
  'pi',
  'opencode',
  'kiro',
  'vibe',
] as const;

export type AgentId = (typeof AGENT_IDS)[number];

type JsonEdit = (data: Json) => string | void;

function editJson(
  root: string,
  path: string,
  edit: JsonEdit,
  removeWhenEmpty: string[] = [],
): FileOutcome {
  const before = readText(path);
  let data: Json = {};
  if (before?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(before);
    } catch {
      return {
        path,
        action: 'skipped',
        note: 'not plain JSON (comments?); add the flui server by hand',
      };
    }
    if (!isRecord(parsed)) {
      return { path, action: 'skipped', note: 'does not hold a JSON object' };
    }
    data = parsed;
  }
  const original = JSON.stringify(data);
  const refusal = edit(data);
  if (refusal) return { path, action: 'skipped', note: refusal };
  if (before !== null && JSON.stringify(data) === original)
    return { path, action: 'unchanged' };
  const empty = Object.keys(data).every((key) => removeWhenEmpty.includes(key));
  if (empty && before === null) return { path, action: 'unchanged' };
  return settle(
    path,
    before,
    empty ? null : `${JSON.stringify(data, null, 2)}\n`,
    root,
  );
}

function setServer(container: string): JsonEdit {
  return (data) => {
    const servers = data[container] ?? {};
    if (!isRecord(servers)) return `"${container}" is not an object`;
    servers[SERVER_NAME] = { ...FLUI_SERVER, args: [...FLUI_SERVER.args] };
    data[container] = servers;
  };
}

function dropServer(container: string): JsonEdit {
  return (data) => {
    const servers = data[container];
    if (!isRecord(servers) || !(SERVER_NAME in servers)) return;
    delete servers[SERVER_NAME];
    if (!Object.keys(servers).length) delete data[container];
  };
}

const GEMINI_DEFAULT_CONTEXT = 'GEMINI.md';

function geminiContext(data: Json): string | void {
  const context = data.context ?? {};
  if (!isRecord(context)) return '"context" is not an object';
  const current = context.fileName;
  let names: string[];
  if (current === undefined) names = [GEMINI_DEFAULT_CONTEXT];
  else if (typeof current === 'string') names = [current];
  else if (
    Array.isArray(current) &&
    current.every((n) => typeof n === 'string')
  )
    names = [...current];
  else return '"context.fileName" is neither a name nor a list of names';
  if (!names.includes('AGENTS.md')) names.push('AGENTS.md');
  context.fileName = names;
  data.context = context;
}

interface OpencodeServers {
  servers?: Json;
  refusal?: string;
}

function opencodeServers(data: Json, create: boolean): OpencodeServers {
  const mcp = data.mcp ?? (create ? {} : undefined);
  if (mcp === undefined) return {};
  if (!isRecord(mcp)) return { refusal: '"mcp" is not an object' };
  const older = Object.entries(mcp).some(
    ([key, value]) =>
      key !== 'servers' &&
      isRecord(value) &&
      ('command' in value || 'type' in value),
  );
  if (older) {
    return {
      refusal:
        'lists servers directly under "mcp", an older layout; add the flui server by hand',
    };
  }
  const servers = mcp.servers ?? (create ? {} : undefined);
  if (servers === undefined) return {};
  if (!isRecord(servers)) return { refusal: '"mcp.servers" is not an object' };
  mcp.servers = servers;
  data.mcp = mcp;
  return { servers };
}

const OPENCODE_FILES = [
  'opencode.jsonc',
  'opencode.json',
  join('.opencode', 'opencode.jsonc'),
  join('.opencode', 'opencode.json'),
];

function opencodePath(root: string): string {
  const existing = OPENCODE_FILES.map((f) => join(root, f)).find((f) =>
    existsSync(f),
  );
  return existing ?? join(root, 'opencode.json');
}

const OPENCODE_SCHEMA = 'https://opencode.ai/config.json';

function opencodeSet(data: Json): string | void {
  if (!Object.keys(data).length) data.$schema = OPENCODE_SCHEMA;
  const { servers, refusal } = opencodeServers(data, true);
  if (refusal) return refusal;
  servers[SERVER_NAME] = {
    type: 'local',
    command: [FLUI_SERVER.command, ...FLUI_SERVER.args],
  };
}

function opencodeDrop(data: Json): string | void {
  const { servers } = opencodeServers(data, false);
  if (!servers || !(SERVER_NAME in servers)) return;
  delete servers[SERVER_NAME];
  const mcp = data.mcp as Json;
  if (!Object.keys(servers).length) delete mcp.servers;
  if (!Object.keys(mcp).length) delete data.mcp;
}

const FLUI_TABLE = /^mcp_servers\s*\.\s*(flui|"flui"|'flui')(\s*\..*)?$/;
const FLUI_KEY = /^\s*(flui|"flui"|'flui')\s*[.=]/;
const ROOT_FLUI_KEY = /^\s*mcp_servers\s*(\.\s*(flui|"flui"|'flui')\s*[.=]|=)/;

const CODEX_ARGS = FLUI_SERVER.args.map((a) => `"${a}"`).join(', ');

export const CODEX_TABLE = `[mcp_servers.${SERVER_NAME}]\ncommand = "${FLUI_SERVER.command}"\nargs = [${CODEX_ARGS}]\n`;

function tomlHeader(line: string): string | null {
  const text = line.trim();
  if (!text.startsWith('[')) return null;
  const open = text.startsWith('[[') ? 2 : 1;
  const close = text.indexOf(']', open);
  if (close === -1) return null;
  let rest = text.slice(close + 1);
  if (rest.startsWith(']')) rest = rest.slice(1);
  rest = rest.trimStart();
  if (rest && !rest.startsWith('#')) return null;
  return text.slice(open, close).trim();
}

function dropTrailingBlankLines(lines: string[]): void {
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end -= 1;
  lines.length = end;
}

function hasFluiTable(content: string): boolean {
  return content.split('\n').some((line) => {
    const header = tomlHeader(line);
    return header !== null && FLUI_TABLE.test(header);
  });
}

function tomlConflict(lines: string[]): boolean {
  let table: string | null = null;
  for (const line of lines) {
    const header = tomlHeader(line);
    if (header !== null) {
      table = header;
      continue;
    }
    if (table === null && ROOT_FLUI_KEY.test(line)) return true;
    if (table === 'mcp_servers' && FLUI_KEY.test(line)) return true;
  }
  return false;
}

export function removeTomlTable(content: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of content.split('\n')) {
    const header = tomlHeader(line);
    if (header !== null) {
      const ours = FLUI_TABLE.test(header);
      if (ours) dropTrailingBlankLines(out);
      else if (skipping && out.length) out.push('');
      skipping = ours;
    }
    if (!skipping) out.push(line);
  }
  dropTrailingBlankLines(out);
  return out.length ? `${out.join('\n')}\n` : '';
}

export function upsertTomlTable(content: string | null): string {
  const kept = removeTomlTable(content ?? '');
  if (tomlConflict(kept.split('\n'))) {
    throw new Error(
      'defines the flui server in a form other than a [mcp_servers.flui] table; edit it by hand',
    );
  }
  return kept ? `${kept}\n${CODEX_TABLE}` : CODEX_TABLE;
}

function editCodex(root: string, write: boolean): FileOutcome {
  const path = join(root, '.codex', 'config.toml');
  const before = readText(path);
  if (!write && (before === null || !hasFluiTable(before)))
    return { path, action: 'unchanged' };
  try {
    const after = write
      ? upsertTomlTable(before)
      : removeTomlTable(before ?? '');
    return settle(path, before, after.trim() ? after : null, root);
  } catch (error) {
    return { path, action: 'skipped', note: (error as Error).message };
  }
}

function editVibe(root: string, write: boolean): FileOutcome {
  const path = join(root, '.vibe', 'config.toml');
  const before = readText(path);
  if (!write && (before === null || !hasVibeServer(before)))
    return { path, action: 'unchanged' };
  try {
    const after = write
      ? setVibeServer(before)
      : removeVibeServer(before ?? '');
    return settle(path, before, after.trim() ? after : null, root);
  } catch (error) {
    return { path, action: 'skipped', note: (error as Error).message };
  }
}

function onlyOurSkill(dir: string): boolean {
  if (!existsSync(dir)) return true;
  for (const entry of readdirSync(dir)) {
    if (entry !== 'skills') return false;
    const skills = join(dir, 'skills');
    if (!statSync(skills).isDirectory()) return false;
    if (readdirSync(skills).some((name) => name !== SERVER_NAME)) return false;
  }
  return true;
}

interface AgentFile {
  detect(root: string): boolean;
  path(root: string): string;
  write(root: string): FileOutcome;
  remove(root: string): FileOutcome;
}

function jsonAgent(
  file: string[],
  container: string,
  marker: string[],
): AgentFile {
  return {
    detect: (root) => existsSync(join(root, ...marker)),
    path: (root) => join(root, ...file),
    write: (root) => editJson(root, join(root, ...file), setServer(container)),
    remove: (root) =>
      existsSync(join(root, ...file))
        ? editJson(root, join(root, ...file), dropServer(container))
        : { path: join(root, ...file), action: 'unchanged' },
  };
}

const AGENT_FILES: Record<Exclude<AgentId, 'claude'>, AgentFile> = {
  cursor: jsonAgent(['.cursor', 'mcp.json'], 'mcpServers', ['.cursor']),
  codex: {
    detect: (root) => existsSync(join(root, '.codex')),
    path: (root) => join(root, '.codex', 'config.toml'),
    write: (root) => editCodex(root, true),
    remove: (root) => editCodex(root, false),
  },
  antigravity: {
    ...jsonAgent(['.agents', 'mcp_config.json'], 'mcpServers', ['.agents']),
    detect: (root) =>
      existsSync(join(root, '.agents')) && !onlyOurSkill(join(root, '.agents')),
  },
  gemini: {
    detect: (root) => existsSync(join(root, '.gemini')),
    path: (root) => join(root, '.gemini', 'settings.json'),
    write: (root) =>
      editJson(
        root,
        join(root, '.gemini', 'settings.json'),
        (data) => setServer('mcpServers')(data) ?? geminiContext(data),
      ),
    remove: (root) =>
      existsSync(join(root, '.gemini', 'settings.json'))
        ? editJson(
            root,
            join(root, '.gemini', 'settings.json'),
            dropServer('mcpServers'),
          )
        : { path: join(root, '.gemini', 'settings.json'), action: 'unchanged' },
  },
  pi: jsonAgent(['.pi', 'mcp.json'], 'mcpServers', ['.pi']),
  opencode: {
    detect: (root) =>
      existsSync(join(root, '.opencode')) ||
      OPENCODE_FILES.slice(0, 2).some((f) => existsSync(join(root, f))),
    path: opencodePath,
    write: (root) =>
      editJson(root, opencodePath(root), opencodeSet, ['$schema']),
    remove: (root) =>
      existsSync(opencodePath(root))
        ? editJson(root, opencodePath(root), opencodeDrop, ['$schema'])
        : { path: opencodePath(root), action: 'unchanged' },
  },
  kiro: jsonAgent(['.kiro', 'settings', 'mcp.json'], 'mcpServers', ['.kiro']),
  vibe: {
    detect: (root) => existsSync(join(root, '.vibe')),
    path: (root) => join(root, '.vibe', 'config.toml'),
    write: (root) => editVibe(root, true),
    remove: (root) => editVibe(root, false),
  },
};

export function detectAgents(root: string): AgentId[] {
  const found: AgentId[] = [];
  if (existsSync(join(root, '.claude')) || existsSync(join(root, 'CLAUDE.md')))
    found.push('claude');
  for (const id of AGENT_IDS) {
    if (id !== 'claude' && AGENT_FILES[id].detect(root)) found.push(id);
  }
  return found;
}

export function parseAgents(value: string): AgentId[] {
  const wanted = value
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  if (wanted.includes('all')) return [...AGENT_IDS];
  const unknown = wanted.filter(
    (w) => !(AGENT_IDS as readonly string[]).includes(w),
  );
  if (unknown.length) {
    throw new Error(
      `Unknown agent ${unknown.join(', ')}. Known: ${AGENT_IDS.join(', ')}, all`,
    );
  }
  return wanted as AgentId[];
}

const MCP_JSON = (root: string) => join(root, '.mcp.json');

export function writeMcpConfigs(
  root: string,
  agents: AgentId[],
): FileOutcome[] {
  const outcomes = [editJson(root, MCP_JSON(root), setServer('mcpServers'))];
  for (const id of agents) {
    if (id !== 'claude') outcomes.push(AGENT_FILES[id].write(root));
  }
  return outcomes;
}

export function removeMcpConfigs(root: string): FileOutcome[] {
  const outcomes: FileOutcome[] = [];
  if (existsSync(MCP_JSON(root)))
    outcomes.push(editJson(root, MCP_JSON(root), dropServer('mcpServers')));
  for (const id of AGENT_IDS) {
    if (id !== 'claude') outcomes.push(AGENT_FILES[id].remove(root));
  }
  return outcomes.filter((o) => o.action !== 'unchanged');
}
