import { MigrationInterface, QueryRunner } from 'typeorm';

/** Operations at a provider that take several calls, kept between one and the next. */
export class ProviderOperations1790000000200 implements MigrationInterface {
  name = 'ProviderOperations1790000000200';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "provider_operations" (
        "key" character varying(200) NOT NULL,
        "method" character varying(64) NOT NULL,
        "provider" character varying(32) NOT NULL,
        "state" character varying(16) NOT NULL,
        "step" integer NOT NULL,
        "attempt" integer NOT NULL,
        "driver" uuid,
        "drivenUntil" TIMESTAMP WITH TIME ZONE,
        "recordSealed" text NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_provider_operations" PRIMARY KEY ("key", "method")
      )
    `);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "provider_installation" (
        "id" character varying(16) NOT NULL,
        "installation" uuid NOT NULL,
        CONSTRAINT "PK_provider_installation" PRIMARY KEY ("id")
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "provider_installation"`);
    await q.query(`DROP TABLE IF EXISTS "provider_operations"`);
  }
}
