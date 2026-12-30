import { MigrationInterface, QueryRunner } from 'typeorm';

const COLUMNS = [
  ['vnets', 'vnets_provider_enum'],
  ['infrastructure_operations', 'infrastructure_operations_provider_enum'],
] as const;

const BEFORE = ['contabo', 'hetzner', 'scaleway', 'byos', 'ovh'];

/** A provider can come from a module, so its name is no longer one of a closed list. */
export class ProviderNames1790000000210 implements MigrationInterface {
  name = 'ProviderNames1790000000210';

  public async up(q: QueryRunner): Promise<void> {
    for (const [table, type] of COLUMNS) {
      await q.query(
        `ALTER TABLE "${table}" ALTER COLUMN "provider" TYPE character varying(32) USING "provider"::text`,
      );
      await q.query(`DROP TYPE IF EXISTS "public"."${type}"`);
    }
  }

  /** Stops when something of a provider that came from a module is still here. */
  public async down(q: QueryRunner): Promise<void> {
    const values = BEFORE.map((name) => `'${name}'`).join(', ');
    for (const [table, type] of COLUMNS) {
      await q.query(`CREATE TYPE "public"."${type}" AS ENUM(${values})`);
      await q.query(
        `ALTER TABLE "${table}" ALTER COLUMN "provider" TYPE "public"."${type}" USING "provider"::"public"."${type}"`,
      );
    }
  }
}
