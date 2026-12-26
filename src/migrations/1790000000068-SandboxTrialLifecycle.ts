import { MigrationInterface, QueryRunner } from 'typeorm';

/** Suspension, confirmed removal and the closing of a trial, and the identities of deleted guests. */
export class SandboxTrialLifecycle1790000000068 implements MigrationInterface {
  name = 'SandboxTrialLifecycle1790000000068';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "sandbox_tenants" ADD COLUMN IF NOT EXISTS "cleaningSince" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `ALTER TABLE "sandbox_trials" ADD COLUMN IF NOT EXISTS "suspendedAt" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `ALTER TABLE "sandbox_trials" ADD COLUMN IF NOT EXISTS "suspendedReason" text`,
    );
    await queryRunner.query(
      `ALTER TABLE "sandbox_trials" ADD COLUMN IF NOT EXISTS "closedAt" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "sandbox_removed_guests" ("idpUserHash" character varying(64) NOT NULL, "removedAt" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_sandbox_removed_guests" PRIMARY KEY ("idpUserHash"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "sandbox_removed_guests"`);
    for (const column of ['closedAt', 'suspendedReason', 'suspendedAt']) {
      await queryRunner.query(
        `ALTER TABLE "sandbox_trials" DROP COLUMN IF EXISTS "${column}"`,
      );
    }
    await queryRunner.query(
      `ALTER TABLE "sandbox_tenants" DROP COLUMN IF EXISTS "cleaningSince"`,
    );
  }
}
