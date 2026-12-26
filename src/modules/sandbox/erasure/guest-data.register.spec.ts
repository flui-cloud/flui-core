jest.mock('@kubernetes/client-node', () => ({}));

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getMetadataArgsStorage } from 'typeorm';
import { conditionOf } from './guest-data-eraser.service';
import { GUEST_DATA, NOT_GUEST_DATA } from './guest-data.register';
import { isSandboxAllowed } from '../constants/sandbox-fence';

const ROOT = join(__dirname, '../../../..');
const NAMES_SOMEBODY =
  /user|email|owner|applicationId|appl.*id|app_?id|principal|requestedby|createdby|actor/i;

const filesUnder = (dir: string, end: string) =>
  readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith(end))
    .map((file) => join(dir, file));

for (const file of filesUnder('src', '.entity.ts')) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require(join(ROOT, file));
}

const tables = new Map<string, { columns: string[]; nullable: string[] }>();
for (const table of getMetadataArgsStorage().tables) {
  const columns = getMetadataArgsStorage().columns.filter(
    (c) => c.target === table.target,
  );
  tables.set(String(table.name), {
    columns: columns.map((c) => c.options.name ?? c.propertyName),
    nullable: columns
      .filter((c) => c.options.nullable)
      .map((c) => c.options.name ?? c.propertyName),
  });
}

describe('what the platform keeps about a guest', () => {
  it('has an answer for every table that names a person or an application', () => {
    const declared = new Set([
      ...GUEST_DATA.map((r) => r.table),
      ...Object.keys(NOT_GUEST_DATA),
    ]);
    const forgotten = [...tables]
      .filter(([, t]) => t.columns.some((c) => NAMES_SOMEBODY.test(c)))
      .map(([name]) => name)
      .filter((name) => !declared.has(name));
    expect(forgotten).toEqual([]);
  });

  it('names tables and columns that exist, and empties only what may be empty', () => {
    const wrong: string[] = [];
    for (const rule of GUEST_DATA) {
      const table = tables.get(rule.table);
      if (!table?.columns.includes(rule.column)) {
        wrong.push(`${rule.table}.${rule.column}`);
      }
      for (const column of rule.blank ?? []) {
        if (!table?.nullable.includes(column)) {
          wrong.push(`${rule.table}.${column} cannot be empty`);
        }
      }
      for (const child of rule.children ?? []) {
        if (!tables.get(child.table)?.columns.includes(child.column)) {
          wrong.push(`${child.table}.${child.column}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('names only tables a migration creates, not ones the code merely declares', () => {
    const created = filesUnder('src/migrations', '.ts')
      .map((file) => readFileSync(join(ROOT, file), 'utf8'))
      .join('\n');
    const named = GUEST_DATA.flatMap((r) => [
      r.table,
      ...(r.children ?? []).map((child) => child.table),
    ]);
    const missing = named.filter(
      (table) =>
        !new RegExp(`CREATE TABLE (IF NOT EXISTS )?"${table}"`).test(created),
    );
    expect(missing).toEqual([]);
  });

  it('also finds a guest named inside what an operator did to them', () => {
    const rules = GUEST_DATA.filter(
      (r) => r.table === 'audit_events' && r.column === 'target',
    );
    expect(rules.map((r) => r.by).sort()).toEqual(['email', 'user']);
    for (const rule of rules) {
      expect(rule.blank).toEqual(['target']);
      expect(conditionOf(rule)).toContain(`'"' || lower(item) || '"'`);
    }
  });

  it('keeps no table on both lists', () => {
    expect(
      GUEST_DATA.map((r) => r.table).filter((t) => t in NOT_GUEST_DATA),
    ).toEqual([]);
  });

  it('is right that a guest cannot create a backup', () => {
    for (const path of [
      '/backups/jobs',
      '/backups/policies',
      '/backups/destinations',
      '/backups/restore',
    ]) {
      expect(isSandboxAllowed('POST', path, true)).toBe(false);
    }
  });
});
