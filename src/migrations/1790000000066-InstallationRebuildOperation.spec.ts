import { migrations } from './index';
import { InstallationRebuildOperation1790000000066 } from './1790000000066-InstallationRebuildOperation';

describe('InstallationRebuildOperation1790000000066', () => {
  it('adds the rebuild and SSH CA handover operations and their steps', async () => {
    const sql: string[] = [];
    await new InstallationRebuildOperation1790000000066().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql[0]).toContain(
      `operationtype_enum" ADD VALUE IF NOT EXISTS 'rebuild_installation'`,
    );
    expect(sql[1]).toContain(
      `operationtype_enum" ADD VALUE IF NOT EXISTS 'hand_over_ssh_ca'`,
    );
    expect(sql).toHaveLength(11);
    expect(sql).toContainEqual(
      expect.stringContaining(
        `currentstep_enum" ADD VALUE IF NOT EXISTS 'rebuild_ssh_ca'`,
      ),
    );
    expect(sql.at(-1)).toContain(
      `currentstep_enum" ADD VALUE IF NOT EXISTS 'ssh_ca_hand_over'`,
    );
  });

  it('runs last, right after the same-provider acknowledgement', () => {
    const at = migrations.indexOf(InstallationRebuildOperation1790000000066);
    expect(migrations[at - 1].name).toBe('BackupSameProviderAck1790000000065');
    expect(at).toBe(migrations.length - 1);
  });
});
