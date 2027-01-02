import { MigrationInterface, QueryRunner } from 'typeorm';

const TABLES = ['dns_zones', 'dns_zone_replicas'];
const typeOf = (table: string) => `"public"."${table}_dnsprovider_enum"`;

const BEFORE = ['hetzner', 'scaleway', 'none'];

/** Who keeps a domain can come from a module, so the list is not closed. */
export class DnsProviders1790000000360 implements MigrationInterface {
  name = 'DnsProviders1790000000360';

  public async up(q: QueryRunner): Promise<void> {
    for (const table of TABLES) {
      await q.query(
        `ALTER TABLE "${table}" ALTER COLUMN "dnsProvider" TYPE character varying(64) USING "dnsProvider"::text`,
      );
      await q.query(`DROP TYPE IF EXISTS ${typeOf(table)}`);
    }
  }

  /** Stops when a domain at a provider that came from a module is still here. */
  public async down(q: QueryRunner): Promise<void> {
    const values = BEFORE.map((name) => `'${name}'`).join(', ');
    for (const table of TABLES) {
      await q.query(`CREATE TYPE ${typeOf(table)} AS ENUM(${values})`);
      await q.query(
        `ALTER TABLE "${table}" ALTER COLUMN "dnsProvider" TYPE ${typeOf(table)} USING "dnsProvider"::text::${typeOf(table)}`,
      );
    }
  }
}
