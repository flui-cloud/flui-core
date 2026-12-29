import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { CHAT_PROGRAM } from './workspace-chat.core';

export const NODE = '/usr/local/bin/node';
const KEPT = '/home/dev/.flui-workspace/agent-chat';

/** Reads exactly what it is told to expect: the other end of the pipe may stay open. */
const INSTALL = `
const fs = require('node:fs');
const path = require('node:path');
const [dir, size] = process.argv.slice(1);
const all = Buffer.alloc(Number(size));
for (let at = 0; at < all.length; ) {
  const read = fs.readSync(0, all, at, all.length - at);
  if (!read) throw new Error('It was cut short');
  at += read;
}
const root = path.dirname(dir);
const files = Object.entries(JSON.parse(all.toString('utf8')));
const whole = () => files.every(([name, text]) => {
  try { return fs.readFileSync(path.join(dir, path.basename(name)), 'utf8') === text; }
  catch { return false; }
});
const made = dir + '.' + process.pid + '.' + Date.now();
for (let i = 0; !whole(); i++) {
  fs.mkdirSync(made, { recursive: true, mode: 0o700 });
  for (const [name, text] of files) fs.writeFileSync(path.join(made, path.basename(name)), text);
  try { fs.renameSync(made, dir); }
  catch (error) {
    // Something is there: another one just finished, or its owner changed it.
    if (i > 4) throw error;
    if (!whole()) fs.rmSync(dir, { recursive: true, force: true });
  }
}
fs.rmSync(made, { recursive: true, force: true });
for (const name of fs.readdirSync(root)) {
  const other = path.join(root, name);
  try {
    // One made just now belongs to somebody still at work.
    if (other !== dir && Date.now() - fs.statSync(other).mtimeMs > 60000)
      fs.rmSync(other, { recursive: true, force: true });
  } catch {}
}
`;

export interface ChatProgram {
  /** Changes with the program, so a Workspace never runs an older one. */
  version: string;
  install: { command: string[]; input: string };
  run: (...args: string[]) => string[];
}

let read: ChatProgram | null = null;

/**
 * Brought in by Flui and not part of the environment's image: it follows the
 * version of Flui that speaks to it, and a Workspace that is on needs no restart.
 */
export function chatProgram(): ChatProgram {
  if (read) return read;
  const from = [
    path.join(__dirname, CHAT_PROGRAM),
    path.join(__dirname, 'modules', 'workspaces', CHAT_PROGRAM),
    path.join(process.cwd(), 'src', 'modules', 'workspaces', CHAT_PROGRAM),
  ].find((dir) => existsSync(dir));
  if (!from) throw new Error('The program for conversations is not there');
  const input = JSON.stringify(
    Object.fromEntries(
      readdirSync(from)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => [name, readFileSync(path.join(from, name), 'utf8')]),
    ),
  );
  const version = createHash('sha256').update(input).digest('hex').slice(0, 12);
  const dir = `${KEPT}/${version}`;
  read = {
    version,
    install: {
      command: [NODE, '-e', INSTALL, dir, String(Buffer.byteLength(input))],
      input,
    },
    run: (...args) => [NODE, `${dir}/${CHAT_PROGRAM}`, ...args],
  };
  return read;
}
