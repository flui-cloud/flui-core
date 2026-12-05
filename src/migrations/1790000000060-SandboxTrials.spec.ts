import { migrations } from './index';
import { SandboxTrials1790000000060 } from './1790000000060-SandboxTrials';

describe('SandboxTrials1790000000060', () => {
  it('creates the trials, keyed once per address and once per account, and their history', async () => {
    const sql: string[] = [];
    await new SandboxTrials1790000000060().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql).toHaveLength(6);
    expect(sql[0]).toContain('CREATE TABLE IF NOT EXISTS "sandbox_trials"');
    expect(sql[1]).toBe(
      'CREATE UNIQUE INDEX IF NOT EXISTS "uq_sandbox_trials_email_key" ON "sandbox_trials" ("emailKey")',
    );
    expect(sql[2]).toBe(
      'CREATE UNIQUE INDEX IF NOT EXISTS "uq_sandbox_trials_user" ON "sandbox_trials" ("userId")',
    );
    expect(sql[4]).toContain('ON DELETE CASCADE');
  });

  it('runs right after the sign-in addresses migration', () => {
    const at = migrations.indexOf(SandboxTrials1790000000060);
    expect(migrations[at - 1].name).toBe('NodeAccessAddresses1790000000059');
  });
});
