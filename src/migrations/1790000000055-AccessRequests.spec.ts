import { migrations } from './index';
import { AccessRequests1790000000055 } from './1790000000055-AccessRequests';

describe('AccessRequests1790000000055', () => {
  it('creates its own table and touches no other', async () => {
    const sql: string[] = [];
    await new AccessRequests1790000000055().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql[0]).toContain('CREATE TABLE IF NOT EXISTS "access_requests"');
    expect(sql.every((q) => q.includes('access_requests'))).toBe(true);
  });

  it('runs right after the SSH CA rotation migration', () => {
    const at = migrations.indexOf(AccessRequests1790000000055);
    expect(migrations[at - 1].name).toBe('SshCaRotation1790000000054');
  });
});
