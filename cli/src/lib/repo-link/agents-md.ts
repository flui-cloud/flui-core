import { join } from 'node:path';
import { normaliseInstallation, RepoLink, withoutTrailing } from './link-file';
import { FileOutcome, readText, settle } from './repo-files';

export const BLOCK_START = '<!-- flui:start -->';
export const BLOCK_END = '<!-- flui:end -->';

export function upsertManagedBlock(
  existing: string | null,
  block: string,
): string {
  if (!existing?.trim()) return `${block}\n`;
  const start = existing.indexOf(BLOCK_START);
  const end = existing.indexOf(BLOCK_END);
  if (start === -1 && end === -1) return `${existing.trimEnd()}\n\n${block}\n`;
  if (start === -1 || end < start) {
    throw new Error(
      `the ${BLOCK_START} / ${BLOCK_END} markers are unbalanced; fix them by hand`,
    );
  }
  return (
    existing.slice(0, start) + block + existing.slice(end + BLOCK_END.length)
  );
}

export function removeManagedBlock(existing: string): string {
  const start = existing.indexOf(BLOCK_START);
  const end = existing.indexOf(BLOCK_END);
  if (start === -1 || end < start) return existing;
  const before = withoutTrailing(existing.slice(0, start), '\n');
  const after = existing.slice(end + BLOCK_END.length).replace(/^\n+/, '');
  if (!before) return after;
  if (!after.trim()) return `${before}\n`;
  return `${before}\n\n${after}`;
}

function markdownCell(text: string): string {
  return text.replaceAll('|', String.raw`\|`);
}

export function renderAgentsBlock(link: RepoLink, local: boolean): string {
  const names = Object.keys(link.environments);
  const env = link.default;
  const choices = names.map((n) => `\`${n}\``).join(', ');
  const rows = Object.entries(link.environments).map(([name, entry]) => {
    const label = name === link.default ? `${name} (default)` : name;
    const where = local
      ? 'kept out of git in `.flui/link.local.json`'
      : normaliseInstallation(entry.installation);
    return `| ${markdownCell(label)} | ${markdownCell(where)} | ${markdownCell(entry.app)} |`;
  });
  return [
    BLOCK_START,
    '## Flui',
    '',
    'This application runs on Flui. Where it is installed:',
    '',
    '| Environment | Installation | App |',
    '|---|---|---|',
    ...rows,
    '',
    `- "The app" in a question about this repository is the app in this table. For its status, logs, metrics, traffic, alerts and deploys, use the tools of the \`flui\` MCP server. Every tool takes an optional \`environment\` argument (${choices}; default \`${env}\`).`,
    '- Call `flui_environments` first: it gives the `appId` and `clusterId` of each environment, which the other tools take as `id` or `applicationId` and `clusterId`, and says which environments this machine can reach.',
    `- Without MCP, run the Flui CLI with \`--env <environment>\`; the app comes from the link:`,
    `  - \`flui app status --env ${env}\``,
    `  - \`flui app logs --env ${env} --level error\``,
    `  - \`flui app metrics --env ${env}\``,
    `  - \`flui app traffic --env ${env}\``,
    `  - \`flui app alerts --env ${env} --firing\``,
    `  - \`flui app list --env ${env}\``,
    "- Never ask for, print or store a Flui API key. Keys stay in the developer's Flui CLI profiles, outside this repository.",
    '- When something does not connect, run `flui link --check` and follow what it prints.',
    BLOCK_END,
  ].join('\n');
}

const CLAUDE_IMPORT = '@AGENTS.md';

function hasClaudeImport(content: string): boolean {
  return content
    .split(/\r?\n/)
    .some((line) => ['@AGENTS.md', '@./AGENTS.md'].includes(line.trim()));
}

export function writeAgentsFiles(
  root: string,
  link: RepoLink,
  local: boolean,
): FileOutcome[] {
  const agentsPath = join(root, 'AGENTS.md');
  const before = readText(agentsPath);
  let next: string;
  try {
    next = upsertManagedBlock(before, renderAgentsBlock(link, local));
  } catch (error) {
    return [
      { path: agentsPath, action: 'skipped', note: (error as Error).message },
    ];
  }
  const outcomes = [settle(agentsPath, before, next, root)];

  const claudePath = join(root, 'CLAUDE.md');
  const claude = readText(claudePath);
  if (claude !== null && !hasClaudeImport(claude)) {
    const next = claude.trim()
      ? `${claude.trimEnd()}\n\n${CLAUDE_IMPORT}\n`
      : `${CLAUDE_IMPORT}\n`;
    outcomes.push(settle(claudePath, claude, next, root));
  }
  return outcomes;
}

export function removeAgentsFiles(root: string): FileOutcome[] {
  const agentsPath = join(root, 'AGENTS.md');
  const before = readText(agentsPath);
  if (!before?.includes(BLOCK_START)) return [];
  const after = removeManagedBlock(before);
  const outcomes = [
    settle(agentsPath, before, after.trim() ? after : null, root),
  ];

  const claudePath = join(root, 'CLAUDE.md');
  const claude = readText(claudePath);
  if (!after.trim() && claude !== null && hasClaudeImport(claude)) {
    const lines = claude
      .split('\n')
      .filter((line) => !['@AGENTS.md', '@./AGENTS.md'].includes(line.trim()));
    const next = lines.join('\n').replace(/\n{3,}/g, '\n\n');
    outcomes.push(
      settle(
        claudePath,
        claude,
        next.trim() ? `${next.trimEnd()}\n` : '',
        root,
      ),
    );
  }
  return outcomes;
}
