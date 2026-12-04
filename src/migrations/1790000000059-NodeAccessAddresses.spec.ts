import { migrations } from './index';
import { NodeAccessAddresses1790000000059 } from './1790000000059-NodeAccessAddresses';

describe('NodeAccessAddresses1790000000059', () => {
  it('creates the sign-in addresses, one row per cluster and address', async () => {
    const sql: string[] = [];
    await new NodeAccessAddresses1790000000059().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql).toHaveLength(2);
    expect(sql[0]).toContain(
      'CREATE TABLE IF NOT EXISTS "node_access_addresses"',
    );
    expect(sql[1]).toBe(
      'CREATE UNIQUE INDEX IF NOT EXISTS "uq_node_access_addresses_cluster_address" ON "node_access_addresses" ("clusterId", "address")',
    );
  });

  it('runs last, right after the certificates step migration', () => {
    const at = migrations.indexOf(NodeAccessAddresses1790000000059);
    expect(migrations[at - 1].name).toBe(
      'CertificateStackUpgrade1790000000058',
    );
    expect(at).toBe(migrations.length - 1);
  });
});
