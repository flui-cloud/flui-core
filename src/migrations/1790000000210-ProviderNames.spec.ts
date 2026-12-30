import { migrations } from './index';
import { ProviderNames1790000000210 } from './1790000000210-ProviderNames';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new ProviderNames1790000000210()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('ProviderNames1790000000210', () => {
  it('is applied, and last', () => {
    expect(migrations.at(-1)).toBe(ProviderNames1790000000210);
  });

  it('keeps what the columns hold', async () => {
    const sql = await run('up');
    expect(
      sql.filter((q) => q.includes('USING "provider"::text')),
    ).toHaveLength(2);
  });

  it('gives the closed list back with every provider it had', async () => {
    expect((await run('down'))[0]).toContain(
      `ENUM('contabo', 'hetzner', 'scaleway', 'byos', 'ovh')`,
    );
  });
});
