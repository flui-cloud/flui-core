import { MigrationInterface, QueryRunner } from 'typeorm';

/** How preview files were put in a repository, and what is under way to take them out of it. */
export class PreviewFilesLeaving1790000000191 implements MigrationInterface {
  name = 'PreviewFilesLeaving1790000000191';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "preview_workflows" ADD COLUMN IF NOT EXISTS "leaving" jsonb, ADD COLUMN IF NOT EXISTS "delivery" character varying(20)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "preview_workflows" DROP COLUMN IF EXISTS "delivery", DROP COLUMN IF EXISTS "leaving"`,
    );
  }
}
