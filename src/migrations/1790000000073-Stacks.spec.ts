import { migrations } from './index';
import { Stacks1790000000073 } from './1790000000073-Stacks';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new Stacks1790000000073()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

const TABLES = ['applications', 'catalog_installs'];

describe('Stacks1790000000073', () => {
  it('creates the table and adds only empty columns to what exists', async () => {
    const up = await run('up');
    expect(up[0]).toContain('CREATE TABLE IF NOT EXISTS "stacks"');
    for (const table of TABLES) {
      expect(up).toContain(
        `ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "stackId" uuid`,
      );
      expect(up).toContain(
        `ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "componentName" character varying(100)`,
      );
    }
    expect(up.join('\n')).not.toMatch(/^\s*(UPDATE|INSERT|DELETE)\b/m);
  });

  it('keeps a name once per stack, and a deleted application out of the way', async () => {
    const up = (await run('up')).join('\n');
    for (const table of TABLES) {
      expect(up).toContain(
        `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_${table}_stack_component" ON "${table}" ("stackId", "componentName") WHERE "stackId" IS NOT NULL AND "deletedAt" IS NULL`,
      );
    }
    expect(up).toContain('ON "stacks" ("projectId", "slug")');
  });

  it('lets a project take its stacks with it, and never an application', async () => {
    const up = await run('up');
    expect(up[0]).toContain(
      'FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE',
    );
    for (const table of TABLES) {
      expect(up).toContain(
        `ALTER TABLE "${table}" ADD CONSTRAINT "FK_${table}_stack" FOREIGN KEY ("stackId") REFERENCES "stacks"("id") ON DELETE SET NULL`,
      );
    }
  });

  it('takes everything back, the table last', async () => {
    const down = await run('down');
    expect(down.at(-1)).toBe('DROP TABLE IF EXISTS "stacks"');
    for (const table of TABLES) {
      expect(down).toContain(
        `ALTER TABLE "${table}" DROP COLUMN IF EXISTS "stackId"`,
      );
    }
  });

  it('is registered after every migration of the last release', () => {
    const at = migrations.indexOf(Stacks1790000000073);
    const released = migrations.findIndex(
      (m) => m.name === 'SandboxSleep1790000000070',
    );
    expect(released).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(released);
  });
});
