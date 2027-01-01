import { MigrationInterface, QueryRunner } from 'typeorm';

/** Which models each application may use, and where each account with a provider is. */
export class ModelAccess1790000000500 implements MigrationInterface {
  name = 'ModelAccess1790000000500';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "inference_connections" ADD COLUMN IF NOT EXISTS "country" character varying(2)`,
    );
    await queryRunner.query(
      `ALTER TABLE "inference_connections" ADD COLUMN IF NOT EXISTS "prefix" character varying(64)`,
    );
    // Applications write this name in front of a model, so it never follows the label again.
    await queryRunner.query(
      `WITH named AS (
        SELECT "id", "created_at",
          COALESCE(NULLIF(trim(both '-' from left(regexp_replace(lower("label"), '[^a-z0-9]+', '-', 'g'), 40)), ''), 'models') AS "base"
        FROM "inference_connections" WHERE "prefix" IS NULL
      ), numbered AS (
        SELECT "id", "base", row_number() OVER (PARTITION BY "base" ORDER BY "created_at", "id") AS "n" FROM named
      )
      UPDATE "inference_connections" c
      SET "prefix" = CASE WHEN n."n" = 1 THEN n."base" ELSE n."base" || '-' || left(c."id"::text, 8) END
      FROM numbered n WHERE n."id" = c."id"`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_inference_connections_prefix" ON "inference_connections" ("prefix")`,
    );
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "model_gateways" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "clusterId" uuid NOT NULL,
        "catalogInstallId" uuid NOT NULL,
        "appliedSetup" character varying(64),
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_model_gateways" PRIMARY KEY ("id")
      )`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_model_gateways_cluster" ON "model_gateways" ("clusterId")`,
    );
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "model_accesses" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "applicationId" uuid NOT NULL,
        "clusterId" uuid NOT NULL,
        "models" jsonb NOT NULL,
        "requestsPerMinute" integer,
        "tokensPerMonth" bigint,
        "variables" jsonb NOT NULL,
        "encryptedKey" text NOT NULL,
        "state" character varying(16) NOT NULL DEFAULT 'waiting',
        "reason" text,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_model_accesses" PRIMARY KEY ("id"),
        CONSTRAINT "FK_model_accesses_application" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE CASCADE
      )`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_model_accesses_application" ON "model_accesses" ("applicationId")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_model_accesses_cluster" ON "model_accesses" ("clusterId")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "model_accesses"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "model_gateways"`);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "UQ_inference_connections_prefix"`,
    );
    await queryRunner.query(
      `ALTER TABLE "inference_connections" DROP COLUMN IF EXISTS "prefix"`,
    );
    await queryRunner.query(
      `ALTER TABLE "inference_connections" DROP COLUMN IF EXISTS "country"`,
    );
  }
}
