import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * What Flui wrote on a pull request, so it changes that one comment and never
 * adds another; which request of a person a row is about; and which
 * repositories GitHub no longer answers for.
 */
export class StackPreviewComments1790000000089 implements MigrationInterface {
  name = 'StackPreviewComments1790000000089';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stacks" ADD COLUMN IF NOT EXISTS "previewsTrouble" jsonb`,
    );
    await queryRunner.query(
      `ALTER TABLE "stack_pull_requests" ADD COLUMN IF NOT EXISTS "askedAt" TIMESTAMP WITH TIME ZONE, ADD COLUMN IF NOT EXISTS "publicNote" text, ADD COLUMN IF NOT EXISTS "comment" jsonb`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_pull_requests" DROP COLUMN IF EXISTS "comment", DROP COLUMN IF EXISTS "publicNote", DROP COLUMN IF EXISTS "askedAt"`,
    );
    await queryRunner.query(
      `ALTER TABLE "stacks" DROP COLUMN IF EXISTS "previewsTrouble"`,
    );
  }
}
