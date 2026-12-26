import { ScalingMemoryTrigger1790000000069 } from './1790000000069-ScalingMemoryTrigger';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new ScalingMemoryTrigger1790000000069()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql.join('\n');
};

describe('ScalingMemoryTrigger1790000000069', () => {
  it('leaves every group that exists with the trigger off, and takes it back', async () => {
    const up = await run('up');
    expect(up).toContain('ADD COLUMN IF NOT EXISTS "memoryTriggerPercent"');
    expect(up).not.toMatch(/DEFAULT|NOT NULL/);
    expect(await run('down')).toContain(
      'DROP COLUMN IF EXISTS "memoryTriggerPercent"',
    );
  });
});
