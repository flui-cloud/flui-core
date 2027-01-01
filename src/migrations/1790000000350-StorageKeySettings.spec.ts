import { migrations } from './index';
import { StorageKeySettings1790000000350 } from './1790000000350-StorageKeySettings';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new StorageKeySettings1790000000350()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('StorageKeySettings1790000000350', () => {
  it('is applied, and can be taken back', async () => {
    expect(migrations).toContain(StorageKeySettings1790000000350);
    expect(await run('up')).toEqual([
      expect.stringContaining('ADD COLUMN IF NOT EXISTS "settings" jsonb'),
    ]);
    expect(await run('down')).toEqual([
      expect.stringContaining('DROP COLUMN IF EXISTS "settings"'),
    ]);
  });
});
