import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE, chatProgram } from './workspace-chat.program';

describe('The program for conversations', () => {
  const { version, install, run } = chatProgram();
  const [node, flag, script, dir, size] = install.command;

  it('is run whole by name, from a place that says its version', () => {
    expect(node).toBe(NODE);
    expect(dir).toBe(`/home/dev/.flui-workspace/agent-chat/${version}`);
    expect(run('list')).toEqual([NODE, `${dir}/agent-chat`, 'list']);
    expect(Buffer.byteLength(install.input)).toBe(Number(size));
  });

  it('is made of files that git keeps, or a release would ship without them', () => {
    const files = readdirSync(join(__dirname, 'agent-chat')).map((name) =>
      join(__dirname, 'agent-chat', name),
    );
    const ignored = spawnSync('git', ['check-ignore', '--no-index', ...files], {
      cwd: __dirname,
    });
    expect(files.length).toBeGreaterThan(2);
    expect(String(ignored.stderr)).toBe('');
    expect(String(ignored.stdout)).toBe('');
  });

  it('is put in place, starts, and takes the older one away', () => {
    const root = mkdtempSync(join(tmpdir(), 'chat-'));
    try {
      for (const to of ['old', 'new', 'new']) {
        // Of a while ago: one of just now may be somebody else's, still at work.
        if (existsSync(join(root, 'old'))) utimesSync(join(root, 'old'), 1, 1);
        const done = spawnSync(
          process.execPath,
          [flag, script, join(root, to), size],
          // More than it waits for: the pipe of a cluster is not closed at the end.
          { input: `${install.input}and more` },
        );
        expect(String(done.stderr)).toBe('');
      }
      expect(readdirSync(root)).toEqual(['new']);
      const listed = spawnSync(
        process.execPath,
        [join(root, 'new', 'agent-chat'), 'list'],
        { env: { HOME: root } },
      );
      expect(JSON.parse(String(listed.stdout))).toEqual([]);
      expect(existsSync(join(root, '.flui-workspace'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is put in place by several at once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chat-'));
    try {
      const codes = await Promise.all(
        Array.from({ length: 8 }, () => {
          const one = spawn(process.execPath, [
            flag,
            script,
            join(root, 'new'),
            size,
          ]);
          one.stdin.end(install.input);
          return new Promise((resolve) => one.on('close', resolve));
        }),
      );
      expect(codes).toEqual(Array.from({ length: 8 }, () => 0));
      expect(readdirSync(root)).toEqual(['new']);
      expect(readdirSync(join(root, 'new'))).toHaveLength(
        Object.keys(JSON.parse(install.input)).length,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
