import { migrations } from './index';
import { BackupSameProviderAck1790000000065 } from './1790000000065-BackupSameProviderAck';

describe('BackupSameProviderAck1790000000065', () => {
  it('records whether a protected cluster keeps its backups at its own provider, and drops the old attestation for opaque destinations', async () => {
    const sql: string[] = [];
    await new BackupSameProviderAck1790000000065().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql).toEqual([
      `ALTER TABLE "backup_cluster_protections" ADD COLUMN IF NOT EXISTS "sameProviderAck" boolean NOT NULL DEFAULT false`,
      `ALTER TABLE "backup_destinations" DROP COLUMN IF EXISTS "offProviderAck"`,
    ]);
  });

  it('runs right after the provider zone name', () => {
    const at = migrations.indexOf(BackupSameProviderAck1790000000065);
    expect(migrations[at - 1].name).toBe(
      'DnsZoneProviderZoneName1790000000064',
    );
  });
});
