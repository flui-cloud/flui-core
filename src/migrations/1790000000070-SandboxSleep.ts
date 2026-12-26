import { MigrationInterface, QueryRunner } from 'typeorm';

/** When a guest's space went to sleep, what was stopped for it, and when it was last woken. */
export class SandboxSleep1790000000070 implements MigrationInterface {
  name = 'SandboxSleep1790000000070';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "sandbox_tenants" ADD COLUMN IF NOT EXISTS "asleepSince" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `ALTER TABLE "sandbox_tenants" ADD COLUMN IF NOT EXISTS "sleepingAppIds" jsonb NOT NULL DEFAULT '[]'`,
    );
    await queryRunner.query(
      `ALTER TABLE "sandbox_tenants" ADD COLUMN IF NOT EXISTS "wokenAt" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const column of ['wokenAt', 'sleepingAppIds', 'asleepSince']) {
      await queryRunner.query(
        `ALTER TABLE "sandbox_tenants" DROP COLUMN IF EXISTS "${column}"`,
      );
    }
  }
}
