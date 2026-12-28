import { MigrationInterface, QueryRunner } from 'typeorm';

/** What was done to the data of a temporary instance, and what was asked about it. Empty on the rows there are. */
export class StackInstanceData1790000000086 implements MigrationInterface {
  name = 'StackInstanceData1790000000086';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "data" jsonb, ADD COLUMN IF NOT EXISTS "dataWanted" jsonb`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "dataWanted", DROP COLUMN IF EXISTS "data"`,
    );
  }
}
