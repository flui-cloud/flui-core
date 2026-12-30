import { migrations } from './index';
import { ProviderOperations1790000000200 } from './1790000000200-ProviderOperations';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new ProviderOperations1790000000200()[direction]({
    query: async (q: string) => {
      sql.push(q.replace(/\s+/g, ' ').trim());
    },
  } as never);
  return sql;
};

describe('ProviderOperations1790000000200', () => {
  it('is applied', () => {
    expect(migrations).toContain(ProviderOperations1790000000200);
  });

  it('keeps one row for what is made and how', async () => {
    expect((await run('up')).join('\n')).toContain(
      'PRIMARY KEY ("key", "method")',
    );
  });

  it('touches no other table on the way back', async () => {
    expect(await run('down')).toEqual([
      'DROP TABLE IF EXISTS "provider_installation"',
      'DROP TABLE IF EXISTS "provider_operations"',
    ]);
  });
});
