import { migrations } from './index';
import { GuestsLeaveShowcase1790000000062 } from './1790000000062-GuestsLeaveShowcase';

describe('GuestsLeaveShowcase1790000000062', () => {
  it('removes the showcase grant from signed-in guests only', async () => {
    const sql: string[] = [];
    await new GuestsLeaveShowcase1790000000062().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql).toHaveLength(1);
    expect(sql[0]).toContain(`"role" = 'showcase_viewer'`);
    expect(sql[0]).toContain(`guest."role" = 'sandbox'`);
    expect(sql[0]).not.toContain('sandbox_visitor');
  });

  it('runs last, right after the sandbox settings', () => {
    const at = migrations.indexOf(GuestsLeaveShowcase1790000000062);
    expect(migrations[at - 1].name).toBe('SandboxSettings1790000000061');
    expect(at).toBe(migrations.length - 1);
  });
});
