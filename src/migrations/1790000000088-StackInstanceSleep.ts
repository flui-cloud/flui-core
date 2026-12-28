import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * What is needed to start a temporary instance that sleeps again, and when one
 * was last used. The instances there are count as used now: what happened
 * before was not recorded.
 */
export class StackInstanceSleep1790000000088 implements MigrationInterface {
  name = 'StackInstanceSleep1790000000088';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "asleep" jsonb, ADD COLUMN IF NOT EXISTS "activeAt" timestamptz DEFAULT now()`,
    );
  }

  /** An older version knows no such state: it finds them ready, with their applications stopped. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "stack_instances" SET "state" = 'ready' WHERE "state" = 'asleep'`,
    );
    await queryRunner.query(
      `ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "activeAt", DROP COLUMN IF EXISTS "asleep"`,
    );
  }
}
