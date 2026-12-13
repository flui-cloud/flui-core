import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describeFinding, inspectAgentHygiene } from './agent-hygiene';

describe('what else tells agents on this machine how to deploy', () => {
  let home: string;
  const repo = '/work/shop';

  const put = (path: string, content: string) => {
    const file = join(home, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'flui-hygiene-'));
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('finds nothing on a clean machine', () => {
    expect(inspectAgentHygiene(repo, home)).toEqual([]);
  });

  it('reports global instructions that send deploys elsewhere, with their lines, and leaves Flui ones alone', () => {
    put(
      '.claude/CLAUDE.md',
      [
        '# Me',
        'Prefer short answers.',
        'Use the acme-ship skill to deploy and roll back apps.',
        'Deploy with Flui when the repository is linked.',
        'It also reads flui.yaml for hosting.',
      ].join('\n'),
    );
    const [finding] = inspectAgentHygiene(repo, home);
    expect(finding).toEqual(
      expect.objectContaining({
        agent: 'Claude Code',
        kind: 'instructions',
        lines: [3, 5],
      }),
    );
    expect(finding.claims).toEqual(
      expect.arrayContaining(['deploy', 'roll back', 'flui.yaml', 'hosting']),
    );
  });

  it('reports skills whose description claims deploys, but not unrelated or Flui skills', () => {
    put(
      '.claude/skills/acme-ship/SKILL.md',
      '---\nname: acme-ship\ndescription: Provision a VPS, deploy an app, check its logs and roll back.\n---\nbody',
    );
    put(
      '.claude/skills/review/SKILL.md',
      '---\nname: review\ndescription: Review a pull request.\n---\n',
    );
    put(
      '.agents/skills/flui/SKILL.md',
      '---\nname: flui\ndescription: Deploy and operate apps on Flui.\n---\n',
    );
    const findings = inspectAgentHygiene(repo, home);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toEqual(
      expect.objectContaining({ kind: 'skill', name: 'acme-ship' }),
    );
    expect(describeFinding(findings[0], home)).toBe(
      '~/.claude/skills/acme-ship/SKILL.md — Claude Code skill "acme-ship" for provision, vps, deploy, roll back',
    );
  });

  it('reports MCP servers of deployment products and a second flui server, never their headers', () => {
    put(
      '.claude.json',
      JSON.stringify({
        mcpServers: {
          vercel: { type: 'http', url: 'https://mcp.vercel.com/x' },
          github: { command: 'github-mcp' },
        },
        projects: {
          [repo]: {
            mcpServers: {
              flui: {
                type: 'http',
                url: 'https://api.flui.acme.eu/api/v1/mcp',
                headers: { Authorization: 'Bearer flui_secret_value' },
              },
            },
          },
          '/elsewhere': { mcpServers: { railway: { command: 'railway' } } },
        },
      }),
    );
    put(
      '.codex/config.toml',
      [
        '[mcp_servers.flui]',
        'command = "flui"',
        'args = ["mcp"]',
        '[mcp_servers.kamal-ops]',
        'command = "kamal-mcp"',
      ].join('\n'),
    );
    const findings = inspectAgentHygiene(repo, home);
    expect(findings.map((f) => [f.agent, f.kind, f.name])).toEqual([
      ['Claude Code', 'mcp', 'vercel'],
      ['Claude Code', 'flui-server', 'flui'],
      ['Codex', 'mcp', 'kamal-ops'],
    ]);
    const text = findings.map((f) => describeFinding(f, home)).join('\n');
    expect(text).toContain('reaching api.flui.acme.eu');
    expect(text).not.toContain('flui_secret_value');
  });

  it('accepts a flui server that starts flui mcp, in JSON configs too', () => {
    put(
      '.cursor/mcp.json',
      JSON.stringify({
        mcpServers: { flui: { command: 'flui', args: ['mcp'] } },
      }),
    );
    expect(inspectAgentHygiene(repo, home)).toEqual([]);
  });

  it('ignores files it cannot parse', () => {
    put('.claude.json', '{ not json');
    put('.gemini/settings.json', '[]');
    expect(inspectAgentHygiene(repo, home)).toEqual([]);
  });
});
