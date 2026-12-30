import { MigrationInterface, QueryRunner } from 'typeorm';

/** The state of an instance whose data a person said is good, when they asked for the last commit of its pull request. */
export class PreviewDataVouched1790000000110 implements MigrationInterface {
  name = 'PreviewDataVouched1790000000110';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_pull_requests" ADD COLUMN IF NOT EXISTS "vouchedGeneration" integer`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_pull_requests" DROP COLUMN IF EXISTS "vouchedGeneration"`,
    );
  }
}
