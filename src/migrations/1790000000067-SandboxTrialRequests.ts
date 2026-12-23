import { MigrationInterface, QueryRunner } from 'typeorm';

/** Where people ask for a trial, and the fingerprint of the token the service that takes their requests presents. */
export class SandboxTrialRequests1790000000067 implements MigrationInterface {
  name = 'SandboxTrialRequests1790000000067';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "sandbox_settings" ADD COLUMN IF NOT EXISTS "trialRequestUrl" text`,
    );
    await queryRunner.query(
      `ALTER TABLE "sandbox_settings" ADD COLUMN IF NOT EXISTS "trialRequestTokenHash" character varying(64)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "sandbox_settings" DROP COLUMN IF EXISTS "trialRequestTokenHash"`,
    );
    await queryRunner.query(
      `ALTER TABLE "sandbox_settings" DROP COLUMN IF EXISTS "trialRequestUrl"`,
    );
  }
}
