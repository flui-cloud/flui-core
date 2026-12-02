import { migrations } from './index';
import { NodeRebootRound1790000000056 } from './1790000000056-NodeRebootRound';

describe('NodeRebootRound1790000000056', () => {
  it('only adds an enum value, so no existing row changes', async () => {
    const sql: string[] = [];
    await new NodeRebootRound1790000000056().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql).toEqual([
      expect.stringContaining("ADD VALUE IF NOT EXISTS 'node_reboot_round'"),
    ]);
  });

  it('runs right after the access requests migration', () => {
    const at = migrations.indexOf(NodeRebootRound1790000000056);
    expect(migrations[at - 1].name).toBe('AccessRequests1790000000055');
  });
});
