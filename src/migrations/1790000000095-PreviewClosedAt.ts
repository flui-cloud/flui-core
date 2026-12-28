import { MigrationInterface, QueryRunner } from 'typeorm';

/** When a pull request was closed: its instance may be left there for a while after. */
export class PreviewClosedAt1790000000095 implements MigrationInterface {
  name = 'PreviewClosedAt1790000000095';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_pull_requests" ADD COLUMN IF NOT EXISTS "closedAt" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_pull_requests" DROP COLUMN IF EXISTS "closedAt"`,
    );
  }
}
