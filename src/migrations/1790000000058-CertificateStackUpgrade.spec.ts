import { migrations } from './index';
import { CertificateStackUpgrade1790000000058 } from './1790000000058-CertificateStackUpgrade';

describe('CertificateStackUpgrade1790000000058', () => {
  it('adds the certificates step of a platform update and nothing else', async () => {
    const sql: string[] = [];
    await new CertificateStackUpgrade1790000000058().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql).toEqual([
      `ALTER TYPE "public"."infrastructure_operations_currentstep_enum" ADD VALUE IF NOT EXISTS 'platform_update_certificates'`,
    ]);
  });

  it('runs last, right after the status report migration', () => {
    const at = migrations.indexOf(CertificateStackUpgrade1790000000058);
    expect(migrations[at - 1].name).toBe(
      'StatusReportDestination1790000000057',
    );
    expect(at).toBe(migrations.length - 1);
  });
});
