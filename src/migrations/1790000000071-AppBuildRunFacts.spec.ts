import { migrations } from './index';
import { AppBuildRunFacts1790000000071 } from './1790000000071-AppBuildRunFacts';

const COLUMNS = ['runNumber', 'event', 'refType', 'imageDigest'];

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new AppBuildRunFacts1790000000071()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql.join('\n');
};

describe('AppBuildRunFacts1790000000071', () => {
  it('leaves every build already recorded as it is, and takes the columns back', async () => {
    const up = await run('up');
    const down = await run('down');
    for (const column of COLUMNS) {
      expect(up).toContain(`ADD COLUMN IF NOT EXISTS "${column}"`);
      expect(down).toContain(`DROP COLUMN IF EXISTS "${column}"`);
    }
    expect(up).not.toMatch(/DEFAULT|NOT NULL|UPDATE/);
  });

  it('is registered', () => {
    expect(migrations).toContain(AppBuildRunFacts1790000000071);
  });
});
