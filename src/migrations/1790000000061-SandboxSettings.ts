import { MigrationInterface, QueryRunner } from 'typeorm';

/** The sandbox settings an owner changes without touching the environment. */
export class SandboxSettings1790000000061 implements MigrationInterface {
  name = 'SandboxSettings1790000000061';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "sandbox_settings" ("id" smallint NOT NULL, "acceptingClaims" boolean, "clusterId" uuid, "maxSlots" integer, "updatedBy" uuid, "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_sandbox_settings" PRIMARY KEY ("id"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "sandbox_settings"`);
  }
}
