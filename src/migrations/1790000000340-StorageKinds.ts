import { MigrationInterface, QueryRunner } from 'typeorm';

const TYPE = 'backup_destinations_provider_enum';

const BEFORE = [
  'hetzner_object_storage',
  'scaleway_object_storage',
  'minio',
  'generic_s3',
  'ovh_object_storage',
];

/** The storage of a provider can come from a module, so the list is not closed. */
export class StorageKinds1790000000340 implements MigrationInterface {
  name = 'StorageKinds1790000000340';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "backup_destinations" ALTER COLUMN "provider" TYPE character varying(64) USING "provider"::text`,
    );
    await q.query(`DROP TYPE IF EXISTS "public"."${TYPE}"`);
  }

  /** Stops when a destination at a provider that came from a module is still here. */
  public async down(q: QueryRunner): Promise<void> {
    const values = BEFORE.map((name) => `'${name}'`).join(', ');
    await q.query(`CREATE TYPE "public"."${TYPE}" AS ENUM(${values})`);
    await q.query(
      `ALTER TABLE "backup_destinations" ALTER COLUMN "provider" TYPE "public"."${TYPE}" USING "provider"::"public"."${TYPE}"`,
    );
  }
}
