import { migrations } from './index';
import { StackInstances1790000000077 } from './1790000000077-StackInstances';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new StackInstances1790000000077()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

const TABLES = ['applications', 'catalog_installs'];

describe('StackInstances1790000000077', () => {
  it('creates the table and adds only an empty column to what exists', async () => {
    const up = await run('up');
    expect(up[0]).toContain('CREATE TABLE IF NOT EXISTS "stack_instances"');
    for (const table of TABLES) {
      expect(up).toContain(
        `ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "stackInstanceId" uuid`,
      );
    }
    expect(up.join('\n')).not.toMatch(/^\s*(UPDATE|INSERT|DELETE)\b/m);
  });

  it('keeps a component once per instance, and one request key once while it is wanted', async () => {
    const up = (await run('up')).join('\n');
    for (const table of TABLES) {
      expect(up).toContain(
        `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_${table}_instance_component" ON "${table}" ("stackInstanceId", "componentName") WHERE "stackInstanceId" IS NOT NULL AND "deletedAt" IS NULL`,
      );
      expect(up).toContain(
        `CHECK ("stackInstanceId" IS NULL OR ("stackId" IS NULL AND "componentName" IS NOT NULL))`,
      );
    }
    expect(up).toContain(
      'ON "stack_instances" ("stackId", "originKey") WHERE "cleaningSince" IS NULL',
    );
  });

  it('does not let a cluster or a project go while an instance is on it', async () => {
    const [table] = await run('up');
    expect(table).toContain(
      'REFERENCES "infrastructure_clusters"("id") ON DELETE RESTRICT',
    );
    expect(table).toContain(
      `CHECK ("projectId" IS NOT NULL OR "state" = 'removed')`,
    );
  });

  it('never lets what was made for an instance pass for permanent', async () => {
    const up = await run('up');
    expect(
      up.filter((q) =>
        q.includes('REFERENCES "stack_instances"("id") ON DELETE RESTRICT'),
      ),
    ).toHaveLength(TABLES.length);
  });

  it('takes everything back, the table last', async () => {
    const down = await run('down');
    expect(down.at(-1)).toBe('DROP TABLE IF EXISTS "stack_instances"');
    for (const table of TABLES) {
      expect(down).toContain(
        `ALTER TABLE "${table}" DROP COLUMN IF EXISTS "stackInstanceId"`,
      );
    }
  });

  it('is registered after the stacks it refers to', () => {
    const at = migrations.indexOf(StackInstances1790000000077);
    const stacks = migrations.findIndex(
      (m) => m.name === 'Stacks1790000000073',
    );
    expect(stacks).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(stacks);
  });
});

describe('taking StackInstances1790000000077 back', () => {
  const down = async (open: number) => {
    const sql: string[] = [];
    const work = new StackInstances1790000000077().down({
      query: async (q: string) => {
        sql.push(q);
        return q.includes('count(') ? [{ open }] : undefined;
      },
    } as never);
    return { sql, work };
  };

  it('refuses while a temporary instance is still there, before touching anything', async () => {
    const { sql, work } = await down(2);
    await expect(work).rejects.toThrow(
      /2 temporary instance\(s\) are not removed yet.*Remove them/s,
    );
    expect(sql).toHaveLength(1);
  });

  it('goes on when only removed ones are on record', async () => {
    const { sql, work } = await down(0);
    await work;
    expect(sql[0]).toContain(`"state" <> 'removed'`);
    expect(sql.at(-1)).toBe('DROP TABLE IF EXISTS "stack_instances"');
  });
});
