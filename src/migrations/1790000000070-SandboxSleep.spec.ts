import { migrations } from './index';
import { SandboxSleep1790000000070 } from './1790000000070-SandboxSleep';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new SandboxSleep1790000000070()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql.join('\n');
};

describe('SandboxSleep1790000000070', () => {
  it('leaves every space that exists awake, and takes it back', async () => {
    const up = await run('up');
    const down = await run('down');
    for (const column of ['asleepSince', 'sleepingAppIds', 'wokenAt']) {
      expect(up).toContain(`ADD COLUMN IF NOT EXISTS "${column}"`);
      expect(down).toContain(`DROP COLUMN IF EXISTS "${column}"`);
    }
  });

  it('runs right after the scaling memory trigger migration', () => {
    const at = migrations.indexOf(SandboxSleep1790000000070);
    expect(migrations[at - 1].name).toBe('ScalingMemoryTrigger1790000000069');
  });
});
