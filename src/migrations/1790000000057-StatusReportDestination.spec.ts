import { migrations } from './index';
import { StatusReportDestination1790000000057 } from './1790000000057-StatusReportDestination';

describe('StatusReportDestination1790000000057', () => {
  it('creates its own table and touches no other', async () => {
    const sql: string[] = [];
    await new StatusReportDestination1790000000057().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql).toEqual([
      expect.stringContaining(
        'CREATE TABLE IF NOT EXISTS "status_report_destination"',
      ),
    ]);
  });

  it('runs last, right after the reboot round migration', () => {
    const at = migrations.indexOf(StatusReportDestination1790000000057);
    expect(migrations[at - 1].name).toBe('NodeRebootRound1790000000056');
    expect(at).toBe(migrations.length - 1);
  });
});
