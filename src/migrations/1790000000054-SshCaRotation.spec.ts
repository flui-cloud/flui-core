import { migrations } from './index';
import { SshCaRotation1790000000054 } from './1790000000054-SshCaRotation';

describe('SshCaRotation1790000000054', () => {
  it('only adds enum values, so no existing row changes', async () => {
    const sql: string[] = [];
    await new SshCaRotation1790000000054().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql).toHaveLength(5);
    expect(sql.every((q) => q.includes('ADD VALUE IF NOT EXISTS'))).toBe(true);
  });

  it('runs right after the identity mail migration', () => {
    const at = migrations.indexOf(SshCaRotation1790000000054);
    expect(migrations[at - 1].name).toBe('AppIdentityEmail1790000000053');
  });
});
