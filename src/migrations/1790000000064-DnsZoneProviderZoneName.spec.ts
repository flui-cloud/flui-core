import { migrations } from './index';
import { DnsZoneProviderZoneName1790000000064 } from './1790000000064-DnsZoneProviderZoneName';

describe('DnsZoneProviderZoneName1790000000064', () => {
  it('adds the provider zone a domain lives in, empty for whole zones', async () => {
    const sql: string[] = [];
    await new DnsZoneProviderZoneName1790000000064().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql).toEqual([
      `ALTER TABLE "dns_zones" ADD COLUMN IF NOT EXISTS "providerZoneName" character varying`,
    ]);
  });

  it('runs last, right after the trial invite codes', () => {
    const at = migrations.indexOf(DnsZoneProviderZoneName1790000000064);
    expect(migrations[at - 1].name).toBe(
      'SandboxTrialInviteCodes1790000000063',
    );
    expect(at).toBe(migrations.length - 1);
  });
});
