import { MigrationInterface, QueryRunner } from 'typeorm';

/** What a build says about itself: its number, what started it, what it was built from and the image it produced. */
export class AppBuildRunFacts1790000000071 implements MigrationInterface {
  name = 'AppBuildRunFacts1790000000071';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "app_builds" ` +
        `ADD COLUMN IF NOT EXISTS "runNumber" integer, ` +
        `ADD COLUMN IF NOT EXISTS "event" character varying(64), ` +
        `ADD COLUMN IF NOT EXISTS "refType" character varying(16), ` +
        `ADD COLUMN IF NOT EXISTS "imageDigest" character varying(80)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "app_builds" ` +
        `DROP COLUMN IF EXISTS "imageDigest", ` +
        `DROP COLUMN IF EXISTS "refType", ` +
        `DROP COLUMN IF EXISTS "event", ` +
        `DROP COLUMN IF EXISTS "runNumber"`,
    );
  }
}
