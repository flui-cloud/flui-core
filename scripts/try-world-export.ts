/**
 * Writes the example world, condensed, to `try/example-world.json`: the public
 * MCP server answers from this file, so it says what the demo shows.
 *
 *   pnpm run try:export          rewrite the file
 *   pnpm run try:export --check  fail when the file is behind the world
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exportTryWorld } from '../src/modules/sandbox/stand-in/try-world';

const FILE = join(__dirname, '..', 'try', 'example-world.json');
const next = `${JSON.stringify(exportTryWorld(), null, 2)}\n`;

if (process.argv.includes('--check')) {
  if (readFileSync(FILE, 'utf8') !== next) {
    console.error(
      'try/example-world.json is behind the example world: pnpm run try:export',
    );
    process.exit(1);
  }
} else {
  writeFileSync(FILE, next);
}
