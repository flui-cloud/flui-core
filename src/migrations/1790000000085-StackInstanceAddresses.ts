import { MigrationInterface, QueryRunner } from 'typeorm';

/** The addresses of a temporary instance, written down before anything answers at them, and when one was closed. Empty on the rows there are. */
export class StackInstanceAddresses1790000000085 implements MigrationInterface {
  name = 'StackInstanceAddresses1790000000085';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "addresses" jsonb`,
    );
    await queryRunner.query(
      `ALTER TABLE "app_endpoints" ADD COLUMN IF NOT EXISTS "closedAt" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "app_endpoints" DROP COLUMN IF EXISTS "closedAt"`,
    );
    await queryRunner.query(
      `ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "addresses"`,
    );
  }
}
