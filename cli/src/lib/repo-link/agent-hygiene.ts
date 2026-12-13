import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { SERVER_NAME } from './agent-files';

export type FindingKind = 'instructions' | 'skill' | 'mcp' | 'flui-server';

export interface HygieneFinding {
  agent: string;
  kind: FindingKind;
  file: string;
  name?: string;
  claims: string[];
  lines?: number[];
}

type McpFormat = 'claude' | 'mcpServers' | 'mcp' | 'toml';

interface AgentSources {
  agent: string;
  instructions: string[][];
  skills: string[][];
  mcp: Array<{ path: string[]; format: McpFormat }>;
}

const SOURCES: AgentSources[] = [
  {
    agent: 'Claude Code',
    instructions: [['.claude', 'CLAUDE.md']],
    skills: [['.claude', 'skills']],
    mcp: [{ path: ['.claude.json'], format: 'claude' }],
  },
  {
    agent: 'Codex',
    instructions: [['.codex', 'AGENTS.md']],
    skills: [
      ['.agents', 'skills'],
      ['.codex', 'skills'],
    ],
    mcp: [{ path: ['.codex', 'config.toml'], format: 'toml' }],
  },
  {
    agent: 'Antigravity / Gemini',
    instructions: [['.gemini', 'GEMINI.md']],
    skills: [
      ['.gemini', 'skills'],
      ['.gemini', 'config', 'skills'],
    ],
    mcp: [
      { path: ['.gemini', 'settings.json'], format: 'mcpServers' },
      { path: ['.gemini', 'config', 'mcp_config.json'], format: 'mcpServers' },
    ],
  },
  {
    agent: 'Cursor',
    instructions: [],
    skills: [],
    mcp: [{ path: ['.cursor', 'mcp.json'], format: 'mcpServers' }],
  },
  {
    agent: 'opencode',
    instructions: [['.config', 'opencode', 'AGENTS.md']],
    skills: [['.config', 'opencode', 'skills']],
    mcp: [{ path: ['.config', 'opencode', 'opencode.json'], format: 'mcp' }],
  },
  {
    agent: 'Kiro',
    instructions: [],
    skills: [],
    mcp: [{ path: ['.kiro', 'settings', 'mcp.json'], format: 'mcpServers' }],
  },
];

const CLAIMS = [
  /\b(deploy(?:s|ed|ing|ments?)?|rollbacks?|roll(?:ing)? back)\b/gi,
  /\b(flui\.yaml|hosting|provision(?:s|ing)?|vps)\b/gi,
  /\b(kubernetes|k8s|helm|day-2|on-call)\b/gi,
];
const NAMES_FLUI = /\bflui\b(?!\.yaml)/i;
const OPS_SERVERS = [
  /\b(deploy\w*|vercel|netlify|railway|render|flyctl|fly\.io|heroku|coolify|dokku|kamal)\b/gi,
  /\b(kube\w*|k8s|helm|aws|gcloud|gcp|azure|cloudflare|digitalocean|hetzner)\b/gi,
  /\b(portainer|ops|vops|infra\w*)\b/gi,
];

function wordsIn(text: string, patterns: RegExp[]): string[] {
  return patterns
    .flatMap((pattern) => [...text.matchAll(pattern)])
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((match) => match[1].toLowerCase());
}

function claimsIn(text: string): string[] {
  return [...new Set(wordsIn(text, CLAIMS))];
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function frontmatter(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const fields: Record<string, string> = {};
  if (!match) return fields;
  for (const line of match[1].split(/\r?\n/)) {
    const colon = line.indexOf(':');
    const key = line.slice(0, colon);
    if (colon < 1 || !/^[A-Za-z_-]+$/.test(key)) continue;
    fields[key] = line
      .slice(colon + 1)
      .trimStart()
      .replace(/^["']|["']$/g, '');
  }
  return fields;
}

function instructionFindings(
  agent: string,
  file: string,
): HygieneFinding | null {
  if (!existsSync(file)) return null;
  const claims = new Set<string>();
  const lines: number[] = [];
  readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .forEach((line, index) => {
      if (NAMES_FLUI.test(line)) return;
      const found = claimsIn(line);
      if (!found.length) return;
      found.forEach((c) => claims.add(c));
      lines.push(index + 1);
    });
  return lines.length
    ? { agent, kind: 'instructions', file, claims: [...claims], lines }
    : null;
}

function skillFindings(agent: string, dir: string): HygieneFinding[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const findings: HygieneFinding[] = [];
  for (const entry of readdirSync(dir)) {
    const file = join(dir, entry, 'SKILL.md');
    if (!existsSync(file)) continue;
    const meta = frontmatter(readFileSync(file, 'utf8'));
    const name = meta.name || entry;
    if (/^flui\b/i.test(name)) continue;
    const description = meta.description ?? '';
    if (NAMES_FLUI.test(description)) continue;
    const claims = claimsIn(description);
    if (claims.length) {
      findings.push({ agent, kind: 'skill', file, name, claims });
    }
  }
  return findings;
}

interface ServerEntry {
  name: string;
  target: string;
}

function describeServer(name: string, raw: unknown): ServerEntry {
  const entry =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const command = [
    entry.command,
    ...(Array.isArray(entry.args) ? entry.args : []),
  ]
    .filter((part): part is string => typeof part === 'string')
    .join(' ');
  const url = [entry.url, entry.httpUrl, entry.serverUrl].find(
    (v): v is string => typeof v === 'string',
  );
  let target = command;
  if (url) {
    try {
      target = new URL(url).host;
    } catch {
      target = 'a remote address';
    }
  }
  return { name, target };
}

function serversOf(record: unknown): ServerEntry[] {
  if (!record || typeof record !== 'object') return [];
  return Object.entries(record as Record<string, unknown>).map(([name, raw]) =>
    describeServer(name, raw),
  );
}

function tomlServers(text: string): ServerEntry[] {
  const servers: ServerEntry[] = [];
  let current: ServerEntry | null = null;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[mcp_servers\.("?)([^"\]]+)\1\]\s*$/.exec(line);
    if (header) {
      current = { name: header[2], target: '' };
      servers.push(current);
      continue;
    }
    if (/^\s*\[/.test(line)) {
      current = null;
      continue;
    }
    if (!current) continue;
    const value = /^\s*(command|url)\s*=\s*"([^"]*)"/.exec(line);
    const args = /^\s*args\s*=\s*\[(.*)\]/.exec(line);
    if (value?.[1] === 'url') {
      try {
        current.target = new URL(value[2]).host;
      } catch {
        current.target = 'a remote address';
      }
    } else if (value) {
      current.target = `${value[2]} ${current.target}`.trim();
    } else if (args) {
      const parts = [...args[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]);
      current.target = `${current.target} ${parts.join(' ')}`.trim();
    }
  }
  return servers;
}

function serversIn(
  file: string,
  format: McpFormat,
  root: string,
): ServerEntry[] {
  if (!existsSync(file)) return [];
  if (format === 'toml') return tomlServers(readFileSync(file, 'utf8'));
  const json = readJson(file);
  if (!json) return [];
  if (format !== 'claude') return serversOf(json[format]);
  const projects =
    json.projects && typeof json.projects === 'object'
      ? (json.projects as Record<string, Record<string, unknown>>)
      : {};
  return [
    ...serversOf(json.mcpServers),
    ...serversOf(projects[resolve(root)]?.mcpServers),
  ];
}

function serverFinding(
  agent: string,
  file: string,
  server: ServerEntry,
): HygieneFinding | null {
  const { name, target } = server;
  if (name === SERVER_NAME) {
    if (/\bflui mcp\b/.test(target)) return null;
    return {
      agent,
      kind: 'flui-server',
      file,
      name,
      claims: [target || 'another address'],
    };
  }
  const [ops] = wordsIn(`${name} ${target}`, OPS_SERVERS);
  return ops ? { agent, kind: 'mcp', file, name, claims: [ops] } : null;
}

function serverFindings(
  agent: string,
  file: string,
  format: McpFormat,
  root: string,
): HygieneFinding[] {
  return serversIn(file, format, root)
    .map((server) => serverFinding(agent, file, server))
    .filter((finding): finding is HygieneFinding => finding !== null);
}

/**
 * What else, outside this repository, tells the coding agents on this machine
 * how to deploy or operate an application. Read only: the files belong to the
 * developer and to other products, so Flui reports and never edits them.
 */
export function inspectAgentHygiene(
  root: string,
  home: string = homedir(),
): HygieneFinding[] {
  const findings: HygieneFinding[] = [];
  for (const source of SOURCES) {
    for (const parts of source.instructions) {
      const found = instructionFindings(source.agent, join(home, ...parts));
      if (found) findings.push(found);
    }
    for (const parts of source.skills) {
      findings.push(...skillFindings(source.agent, join(home, ...parts)));
    }
    for (const { path, format } of source.mcp) {
      findings.push(
        ...serverFindings(source.agent, join(home, ...path), format, root),
      );
    }
  }
  return findings;
}

export function describeFinding(
  finding: HygieneFinding,
  home = homedir(),
): string {
  const where = finding.file.startsWith(home)
    ? `~${finding.file.slice(home.length)}`
    : finding.file;
  const claims = finding.claims.join(', ');
  switch (finding.kind) {
    case 'instructions':
      return `${where}:${finding.lines?.join(',')} — ${finding.agent} instructions about ${claims}`;
    case 'skill':
      return `${where} — ${finding.agent} skill "${finding.name}" for ${claims}`;
    case 'mcp':
      return `${where} — ${finding.agent} MCP server "${finding.name}" (${claims})`;
    case 'flui-server':
      return `${where} — a second ${finding.agent} MCP server named "${finding.name}", reaching ${claims} instead of this repository's environments`;
  }
}
