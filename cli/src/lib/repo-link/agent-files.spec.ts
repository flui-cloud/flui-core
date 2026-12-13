import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CODEX_TABLE,
  detectAgents,
  parseAgents,
  removeMcpConfigs,
  removeTomlTable,
  upsertTomlTable,
  writeMcpConfigs,
} from './agent-files';
import { removeSkills, writeSkills } from './agent-skills';
import {
  BLOCK_END,
  BLOCK_START,
  removeAgentsFiles,
  writeAgentsFiles,
} from './agents-md';
import { ignoreLocalLink, removeLinkFiles } from './repo-files';
import { RepoLink } from './link-file';

const LINK: RepoLink = {
  version: 1,
  default: 'production',
  environments: {
    production: {
      installation: 'https://api.flui.acme.eu/api/v1',
      app: 'shop',
    },
    staging: { installation: 'https://api.staging.acme.eu', app: 'shop' },
  },
};

describe('repo link agent files', () => {
  let root: string;
  const file = (...parts: string[]) => join(root, ...parts);
  const read = (...parts: string[]) => readFileSync(file(...parts), 'utf8');
  const put = (content: string, ...parts: string[]) => {
    mkdirSync(dirname(file(...parts)), { recursive: true });
    writeFileSync(file(...parts), content);
  };
  const json = (...parts: string[]) => JSON.parse(read(...parts));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'flui-agents-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('AGENTS.md', () => {
    it('is created with the managed block when missing', () => {
      const [outcome] = writeAgentsFiles(root, LINK, false);
      expect(outcome.action).toBe('created');
      const text = read('AGENTS.md');
      expect(text.startsWith(BLOCK_START)).toBe(true);
      expect(text).toContain(
        '| production (default) | https://api.flui.acme.eu | shop |',
      );
      expect(text).toContain(
        '| staging | https://api.staging.acme.eu | shop |',
      );
      expect(text).toContain('`flui app logs --env production --level error`');
      expect(text).toContain('flui link --check');
      expect(existsSync(file('CLAUDE.md'))).toBe(false);
    });

    it('replaces only the managed block and is idempotent', () => {
      put(
        `# House rules\n\nUse pnpm.\n\n${BLOCK_START}\nold\n${BLOCK_END}\n\n## Tail\nkeep me\n`,
        'AGENTS.md',
      );
      writeAgentsFiles(root, LINK, false);
      const text = read('AGENTS.md');
      expect(
        text.startsWith('# House rules\n\nUse pnpm.\n\n<!-- flui:start -->'),
      ).toBe(true);
      expect(text.endsWith(`${BLOCK_END}\n\n## Tail\nkeep me\n`)).toBe(true);
      expect(text).not.toContain('\nold\n');

      const [again] = writeAgentsFiles(root, LINK, false);
      expect(again.action).toBe('unchanged');
    });

    it('appends the block below existing content', () => {
      put('# Rules\n', 'AGENTS.md');
      writeAgentsFiles(root, LINK, false);
      expect(read('AGENTS.md').startsWith(`# Rules\n\n${BLOCK_START}`)).toBe(
        true,
      );
    });

    it('leaves a file with unbalanced markers alone', () => {
      put(`${BLOCK_START}\nno end\n`, 'AGENTS.md');
      const [outcome] = writeAgentsFiles(root, LINK, false);
      expect(outcome.action).toBe('skipped');
      expect(read('AGENTS.md')).toBe(`${BLOCK_START}\nno end\n`);
    });

    it('hides addresses for a local link', () => {
      writeAgentsFiles(root, LINK, true);
      expect(read('AGENTS.md')).not.toContain('acme.eu');
    });

    it('adds @AGENTS.md to an existing CLAUDE.md once', () => {
      put('# Claude\n', 'CLAUDE.md');
      writeAgentsFiles(root, LINK, false);
      expect(read('CLAUDE.md')).toBe('# Claude\n\n@AGENTS.md\n');
      writeAgentsFiles(root, LINK, false);
      expect(read('CLAUDE.md')).toBe('# Claude\n\n@AGENTS.md\n');
    });

    it('removes the block, and the file when nothing else was in it', () => {
      put('# Rules\n', 'AGENTS.md');
      writeAgentsFiles(root, LINK, false);
      removeAgentsFiles(root);
      expect(read('AGENTS.md')).toBe('# Rules\n');

      rmSync(file('AGENTS.md'));
      put('# Claude\n', 'CLAUDE.md');
      writeAgentsFiles(root, LINK, false);
      removeAgentsFiles(root);
      expect(existsSync(file('AGENTS.md'))).toBe(false);
      expect(read('CLAUDE.md')).toBe('# Claude\n');
    });
  });

  describe('MCP configuration', () => {
    const OTHER = { command: 'npx', args: ['other-server'], env: { A: '1' } };

    it('adds flui to .mcp.json, keeping other servers, and is idempotent', () => {
      put(
        JSON.stringify({ mcpServers: { other: OTHER }, extra: true }),
        '.mcp.json',
      );
      writeMcpConfigs(root, []);
      expect(json('.mcp.json')).toEqual({
        mcpServers: { other: OTHER, flui: { command: 'flui', args: ['mcp'] } },
        extra: true,
      });
      const [again] = writeMcpConfigs(root, []);
      expect(again.action).toBe('unchanged');
    });

    it('replaces an older flui entry, such as one holding a key', () => {
      put(
        JSON.stringify({
          mcpServers: {
            flui: {
              url: 'https://x/mcp',
              headers: { Authorization: 'Bearer k' },
            },
          },
        }),
        '.mcp.json',
      );
      writeMcpConfigs(root, []);
      expect(json('.mcp.json').mcpServers.flui).toEqual({
        command: 'flui',
        args: ['mcp'],
      });
    });

    it.each([
      ['cursor', ['.cursor', 'mcp.json']],
      ['antigravity', ['.agents', 'mcp_config.json']],
      ['pi', ['.pi', 'mcp.json']],
      ['kiro', ['.kiro', 'settings', 'mcp.json']],
    ] as const)('merges %s into %j and removes only flui', (agent, parts) => {
      put(
        JSON.stringify({ mcpServers: { other: OTHER }, theme: 'dark' }),
        ...parts,
      );
      writeMcpConfigs(root, [agent]);
      expect(json(...parts).mcpServers).toEqual({
        other: OTHER,
        flui: { command: 'flui', args: ['mcp'] },
      });
      expect(json(...parts).theme).toBe('dark');
      const second = writeMcpConfigs(root, [agent]);
      expect(second.every((o) => o.action === 'unchanged')).toBe(true);

      removeMcpConfigs(root);
      expect(json(...parts)).toEqual({
        mcpServers: { other: OTHER },
        theme: 'dark',
      });
      expect(existsSync(file('.mcp.json'))).toBe(false);
    });

    it('creates a file it was asked for and removes it with its folders when only flui was in it', () => {
      writeMcpConfigs(root, ['kiro']);
      expect(json('.kiro', 'settings', 'mcp.json')).toEqual({
        mcpServers: { flui: { command: 'flui', args: ['mcp'] } },
      });
      removeMcpConfigs(root);
      expect(existsSync(file('.kiro'))).toBe(false);
    });

    it('refuses to rewrite a file with comments', () => {
      put('{ // mine\n "mcpServers": {} }', '.cursor', 'mcp.json');
      const outcomes = writeMcpConfigs(root, ['cursor']);
      expect(outcomes[1].action).toBe('skipped');
      expect(read('.cursor', 'mcp.json')).toBe(
        '{ // mine\n "mcpServers": {} }',
      );
    });

    it('points Gemini at AGENTS.md without dropping its own context file', () => {
      put(JSON.stringify({ theme: 'x' }), '.gemini', 'settings.json');
      writeMcpConfigs(root, ['gemini']);
      expect(json('.gemini', 'settings.json')).toEqual({
        theme: 'x',
        mcpServers: { flui: { command: 'flui', args: ['mcp'] } },
        context: { fileName: ['GEMINI.md', 'AGENTS.md'] },
      });

      put(
        JSON.stringify({ context: { fileName: 'RULES.md', other: 1 } }),
        '.gemini',
        'settings.json',
      );
      writeMcpConfigs(root, ['gemini']);
      expect(json('.gemini', 'settings.json').context).toEqual({
        fileName: ['RULES.md', 'AGENTS.md'],
        other: 1,
      });

      writeMcpConfigs(root, ['gemini']);
      expect(json('.gemini', 'settings.json').context.fileName).toEqual([
        'RULES.md',
        'AGENTS.md',
      ]);
      removeMcpConfigs(root);
      expect(json('.gemini', 'settings.json').mcpServers).toBeUndefined();
    });

    it('writes opencode in its documented local-server shape', () => {
      writeMcpConfigs(root, ['opencode']);
      expect(json('opencode.json')).toEqual({
        $schema: 'https://opencode.ai/config.json',
        mcp: { servers: { flui: { type: 'local', command: ['flui', 'mcp'] } } },
      });
      removeMcpConfigs(root);
      expect(existsSync(file('opencode.json'))).toBe(false);

      put(
        JSON.stringify({
          model: 'm',
          mcp: { servers: { other: { type: 'local', command: ['x'] } } },
        }),
        'opencode.json',
      );
      writeMcpConfigs(root, ['opencode']);
      expect(json('opencode.json')).toEqual({
        model: 'm',
        mcp: {
          servers: {
            other: { type: 'local', command: ['x'] },
            flui: { type: 'local', command: ['flui', 'mcp'] },
          },
        },
      });
    });

    it('leaves an opencode file in the older layout alone', () => {
      put(
        JSON.stringify({ mcp: { other: { type: 'local', command: ['x'] } } }),
        'opencode.json',
      );
      const outcomes = writeMcpConfigs(root, ['opencode']);
      expect(outcomes[1].action).toBe('skipped');
    });
  });

  describe('Codex TOML', () => {
    const EXISTING = [
      'model = "gpt-5"',
      '',
      '[mcp_servers.other]',
      'command = "npx"',
      'args = ["-y", "other"]',
      '',
      '[mcp_servers.flui]',
      'url = "https://old/mcp"',
      '',
      '[mcp_servers.flui.env]',
      'TOKEN = "x"',
      '',
      '[profiles.fast]',
      'model = "small"',
      '',
    ].join('\n');

    it('replaces the flui table and its sub-tables, keeping everything else', () => {
      const next = upsertTomlTable(EXISTING);
      expect(next).toBe(
        [
          'model = "gpt-5"',
          '',
          '[mcp_servers.other]',
          'command = "npx"',
          'args = ["-y", "other"]',
          '',
          '[profiles.fast]',
          'model = "small"',
          '',
          CODEX_TABLE,
        ].join('\n'),
      );
      expect(upsertTomlTable(next)).toBe(next);
      expect(removeTomlTable(next)).toBe(
        'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "npx"\nargs = ["-y", "other"]\n\n[profiles.fast]\nmodel = "small"\n',
      );
    });

    it('creates the table in an empty or missing file', () => {
      expect(upsertTomlTable(null)).toBe(
        '[mcp_servers.flui]\ncommand = "flui"\nargs = ["mcp"]\n',
      );
      expect(upsertTomlTable('')).toBe(CODEX_TABLE);
    });

    it('will not add a second definition next to an inline one', () => {
      expect(() =>
        upsertTomlTable('[mcp_servers]\nflui = { command = "x" }\n'),
      ).toThrow(/by hand/);
      expect(() => upsertTomlTable('mcp_servers.flui.command = "x"\n')).toThrow(
        /by hand/,
      );
    });

    it('merges .codex/config.toml on disk and removes the file it created', () => {
      put('model = "gpt-5"\n', '.codex', 'config.toml');
      writeMcpConfigs(root, ['codex']);
      expect(read('.codex', 'config.toml')).toBe(
        `model = "gpt-5"\n\n${CODEX_TABLE}`,
      );
      expect(writeMcpConfigs(root, ['codex'])[1].action).toBe('unchanged');
      removeMcpConfigs(root);
      expect(read('.codex', 'config.toml')).toBe('model = "gpt-5"\n');

      rmSync(file('.codex'), { recursive: true });
      writeMcpConfigs(root, ['codex']);
      removeMcpConfigs(root);
      expect(existsSync(file('.codex'))).toBe(false);
    });
  });

  describe('detection and skills', () => {
    it('detects agents from folders already in the repository', () => {
      mkdirSync(file('.cursor'));
      mkdirSync(file('.codex'));
      put('{}', 'opencode.json');
      expect(detectAgents(root)).toEqual(['cursor', 'codex', 'opencode']);
    });

    it('does not take its own skill folder for Antigravity', () => {
      writeSkills(root, '# skill', false);
      expect(detectAgents(root)).toEqual(['claude']);
      mkdirSync(file('.agents', 'rules'));
      expect(detectAgents(root)).toEqual(['claude', 'antigravity']);
    });

    it('parses --agents', () => {
      expect(parseAgents('codex, cursor')).toEqual(['codex', 'cursor']);
      expect(parseAgents('all')).toHaveLength(8);
      expect(() => parseAgents('vim')).toThrow(/Unknown agent vim/);
    });

    it('writes the skill for both readers, keeps it out of git for a local link, and removes it', () => {
      const outcomes = writeSkills(root, '# skill', true);
      expect(read('.agents', 'skills', 'flui', 'SKILL.md')).toBe('# skill\n');
      expect(read('.claude', 'skills', 'flui', 'SKILL.md')).toBe('# skill\n');
      expect(read('.claude', 'skills', 'flui', '.gitignore')).toBe('*\n');
      expect(outcomes.filter((o) => o.action === 'created')).toHaveLength(4);

      writeSkills(root, '# skill', false);
      expect(existsSync(file('.claude', 'skills', 'flui', '.gitignore'))).toBe(
        false,
      );

      put('keep', '.claude', 'settings.json');
      removeSkills(root);
      expect(existsSync(file('.agents'))).toBe(false);
      expect(existsSync(file('.claude', 'skills'))).toBe(false);
      expect(read('.claude', 'settings.json')).toBe('keep');
    });

    it('ignores the local link inside .flui and forgets it on unlink', () => {
      put('{}', '.flui', 'link.local.json');
      ignoreLocalLink(root);
      expect(ignoreLocalLink(root).action).toBe('unchanged');
      expect(read('.flui', '.gitignore')).toBe('link.local.json\n');
      removeLinkFiles(root, [file('.flui', 'link.local.json')]);
      expect(existsSync(file('.flui'))).toBe(false);
    });
  });
});
