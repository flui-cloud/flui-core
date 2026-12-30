import { MigrationInterface, QueryRunner } from 'typeorm';

/** Permanent copies made with the data of their original. */
export class CloneRealData1790000000094 implements MigrationInterface {
  name = 'CloneRealData1790000000094';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stacks" ADD COLUMN IF NOT EXISTS "copiedData" jsonb`,
    );
    await queryRunner.query(
      `ALTER TABLE "applications" ADD COLUMN IF NOT EXISTS "linesFrom" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "applications" DROP COLUMN IF EXISTS "linesFrom"`,
    );
    await queryRunner.query(
      `ALTER TABLE "stacks" DROP COLUMN IF EXISTS "copiedData"`,
    );
  }
}
