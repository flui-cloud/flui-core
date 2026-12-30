import { migrations } from './index';
import { ApiKeyTemporaryInstances1790000000080 } from './1790000000080-ApiKeyTemporaryInstances';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new ApiKeyTemporaryInstances1790000000080()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('ApiKeyTemporaryInstances1790000000080', () => {
  it('leaves every existing key as it is', async () => {
    const [up, ...rest] = await run('up');
    expect(up).toContain(
      'ADD COLUMN IF NOT EXISTS "temporaryInstancesOnly" boolean',
    );
    expect(up).not.toMatch(/DEFAULT|NOT NULL|UPDATE/);
    expect(rest).toEqual([]);
  });

  it('going back, closes the limited keys before their limit is gone', async () => {
    const [close, drop] = await run('down');
    expect(close).toMatch(/"revoked" = true WHERE "temporaryInstancesOnly"$/);
    expect(drop).toContain('DROP COLUMN IF EXISTS "temporaryInstancesOnly"');
  });

  it('is registered', () => {
    expect(migrations).toContain(ApiKeyTemporaryInstances1790000000080);
  });
});
