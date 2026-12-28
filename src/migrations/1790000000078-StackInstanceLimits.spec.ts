import { migrations } from './index';
import { StackInstanceLimits1790000000078 } from './1790000000078-StackInstanceLimits';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new StackInstanceLimits1790000000078()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('StackInstanceLimits1790000000078', () => {
  it('adds to what exists and rewrites none of it', async () => {
    const up = await run('up');
    expect(up.join('\n')).not.toMatch(/^\s*(UPDATE|INSERT|DELETE)\b/m);
    for (const query of up.filter((q) => q.startsWith('ALTER'))) {
      expect(query).toContain('ADD COLUMN IF NOT EXISTS');
      if (query.includes('NOT NULL')) expect(query).toContain('DEFAULT');
    }
  });

  it('takes back every column and the table', async () => {
    const [up, down] = [await run('up'), await run('down')];
    const added = up.flatMap(
      (q) => /NOT EXISTS "(\w+)" jsonb/.exec(q)?.[1] ?? [],
    );
    expect(added).toEqual([
      'instanceLimits',
      'dependencyChoices',
      'reserved',
      'ceiling',
    ]);
    for (const column of added) {
      expect(down.join('\n')).toContain(`DROP COLUMN IF EXISTS "${column}"`);
    }
    expect(down.at(-1)).toBe('DROP TABLE IF EXISTS "stack_instance_settings"');
  });

  it('is registered after the instances it describes', () => {
    const at = migrations.indexOf(StackInstanceLimits1790000000078);
    const instances = migrations.findIndex(
      (m) => m.name === 'StackInstances1790000000077',
    );
    expect(instances).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(instances);
  });
});
