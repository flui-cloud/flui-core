import { migrations } from './index';
import { SandboxSettings1790000000061 } from './1790000000061-SandboxSettings';

describe('SandboxSettings1790000000061', () => {
  it('creates the one-row settings table', async () => {
    const sql: string[] = [];
    await new SandboxSettings1790000000061().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql).toHaveLength(1);
    expect(sql[0]).toContain('CREATE TABLE IF NOT EXISTS "sandbox_settings"');
  });

  it('runs last, right after the trials migration', () => {
    const at = migrations.indexOf(SandboxSettings1790000000061);
    expect(migrations[at - 1].name).toBe('SandboxTrials1790000000060');
    expect(at).toBe(migrations.length - 1);
  });
});
