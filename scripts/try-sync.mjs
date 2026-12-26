#!/usr/bin/env node
// Copies the files in `try/` to the repositories that read them, or, with
// --check, fails when the content of a copy differs: each repository formats its
// own files. The files here are the only ones edited.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const siblings = resolve(root, '..');
const targets = [
  ['catalogue.json', join(root, 'cli/src/lib/try/catalogue.json')],
  [
    'catalogue.json',
    join(siblings, 'flui-managed/apps/mcp/src/content/catalogue.json'),
  ],
  [
    'example-world.json',
    join(siblings, 'flui-managed/apps/mcp/src/content/example-world.json'),
  ],
  [
    'catalogue.json',
    join(siblings, 'flui.landing/src/data/try-catalogue.json'),
  ],
  [
    'catalogue.json',
    join(
      siblings,
      'flui-dashboard/src/app/features/components/auth/try/try-catalogue.json',
    ),
  ],
];
const check = process.argv.includes('--check');
let behind = 0;
for (const [name, target] of targets) {
  const repo = target.startsWith(root)
    ? root
    : join(siblings, relative(siblings, target).split('/')[0]);
  if (!existsSync(repo)) continue;
  const source = readFileSync(join(root, 'try', name), 'utf8');
  const current = existsSync(target) ? readFileSync(target, 'utf8') : null;
  if (
    current !== null &&
    isDeepStrictEqual(JSON.parse(current), JSON.parse(source))
  )
    continue;
  behind += 1;
  if (check) {
    console.error(
      `${relative(siblings, target)} differs from flui-core/try/${name}`,
    );
  } else {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source);
    console.log(`updated ${relative(siblings, target)}`);
  }
}
if (check && behind) {
  console.error('Run: node scripts/try-sync.mjs');
  process.exit(1);
}
