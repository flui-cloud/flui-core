import { MigrationInterface, QueryRunner } from 'typeorm';

/** What a release really ran, by content, and everything it was configured with. */
export class RevisionArtifacts1790000000076 implements MigrationInterface {
  name = 'RevisionArtifacts1790000000076';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "app_revisions" ` +
        `ADD COLUMN IF NOT EXISTS "imageDigest" character varying(80), ` +
        `ADD COLUMN IF NOT EXISTS "imageDigestCheckedAt" TIMESTAMP WITH TIME ZONE, ` +
        `ADD COLUMN IF NOT EXISTS "imageDigestReads" smallint, ` +
        `ADD COLUMN IF NOT EXISTS "recordsImage" boolean, ` +
        `ADD COLUMN IF NOT EXISTS "containerImages" jsonb, ` +
        `ADD COLUMN IF NOT EXISTS "configurationSealed" text`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_app_revisions_operation" ON "app_revisions" ("operationId")`,
    );
    await queryRunner.query(
      `ALTER TABLE "images" ADD COLUMN IF NOT EXISTS "imageDigest" character varying(80)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "images" DROP COLUMN IF EXISTS "imageDigest"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_app_revisions_operation"`,
    );
    await queryRunner.query(
      `ALTER TABLE "app_revisions" ` +
        `DROP COLUMN IF EXISTS "configurationSealed", ` +
        `DROP COLUMN IF EXISTS "containerImages", ` +
        `DROP COLUMN IF EXISTS "recordsImage", ` +
        `DROP COLUMN IF EXISTS "imageDigestReads", ` +
        `DROP COLUMN IF EXISTS "imageDigestCheckedAt", ` +
        `DROP COLUMN IF EXISTS "imageDigest"`,
    );
  }
}
