import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

export type FileAction =
  | 'created'
  | 'updated'
  | 'unchanged'
  | 'removed'
  | 'skipped';

export interface FileOutcome {
  path: string;
  action: FileAction;
  note?: string;
}

export type Json = Record<string, unknown>;

export function isRecord(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function readText(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

export function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export function pruneEmptyDirs(from: string, root: string): void {
  let dir = resolve(from);
  const stop = resolve(root);
  while (dir.startsWith(stop + sep)) {
    if (!existsSync(dir) || readdirSync(dir).length) return;
    rmdirSync(dir);
    dir = dirname(dir);
  }
}

export function removeFile(root: string, path: string): FileOutcome | null {
  if (!existsSync(path)) return null;
  rmSync(path, { force: true });
  pruneEmptyDirs(dirname(path), root);
  return { path, action: 'removed' };
}

export function settle(
  path: string,
  before: string | null,
  after: string | null,
  root: string,
): FileOutcome {
  if (after === null) {
    return removeFile(root, path) ?? { path, action: 'unchanged' };
  }
  if (before === after) return { path, action: 'unchanged' };
  writeText(path, after);
  return { path, action: before === null ? 'created' : 'updated' };
}

const LOCAL_IGNORE_LINE = 'link.local.json';

export function ignoreLocalLink(root: string): FileOutcome {
  const path = join(root, '.flui', '.gitignore');
  const before = readText(path);
  const lines = (before ?? '').split('\n').filter((l) => l.trim());
  if (lines.includes(LOCAL_IGNORE_LINE)) return { path, action: 'unchanged' };
  return settle(
    path,
    before,
    `${[...lines, LOCAL_IGNORE_LINE].join('\n')}\n`,
    root,
  );
}

export function forgetLocalLinkIgnore(root: string): FileOutcome | null {
  const path = join(root, '.flui', '.gitignore');
  const before = readText(path);
  if (before === null) return null;
  const lines = before
    .split('\n')
    .filter((l) => l.trim() && l.trim() !== LOCAL_IGNORE_LINE);
  return settle(
    path,
    before,
    lines.length ? `${lines.join('\n')}\n` : null,
    root,
  );
}

export function removeLinkFiles(root: string, files: string[]): FileOutcome[] {
  const outcomes: FileOutcome[] = [];
  for (const file of files) {
    const removed = removeFile(root, file);
    if (removed) outcomes.push(removed);
  }
  const ignore = forgetLocalLinkIgnore(root);
  if (ignore && ignore.action !== 'unchanged') outcomes.push(ignore);
  return outcomes;
}

export function displayPath(root: string, path: string): string {
  return relative(root, path) || path;
}
