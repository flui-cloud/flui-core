import { SandboxTrialLifecycle1790000000068 } from './1790000000068-SandboxTrialLifecycle';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new SandboxTrialLifecycle1790000000068()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('SandboxTrialLifecycle1790000000068', () => {
  it('adds what suspension, confirmed removal and closing need, and takes it back', async () => {
    const up = (await run('up')).join('\n');
    const down = (await run('down')).join('\n');
    for (const column of [
      'cleaningSince',
      'suspendedAt',
      'suspendedReason',
      'closedAt',
    ]) {
      expect(up).toContain(`ADD COLUMN IF NOT EXISTS "${column}"`);
      expect(down).toContain(`DROP COLUMN IF EXISTS "${column}"`);
    }
    expect(up).toContain('CREATE TABLE IF NOT EXISTS "sandbox_removed_guests"');
  });
});
