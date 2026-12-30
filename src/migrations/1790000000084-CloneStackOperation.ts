import { MigrationInterface, QueryRunner } from 'typeorm';

/** The operation that makes a permanent copy of a stack. */
export class CloneStackOperation1790000000084 implements MigrationInterface {
  name = 'CloneStackOperation1790000000084';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."infrastructure_operations_operationtype_enum" ADD VALUE IF NOT EXISTS 'clone_stack'`,
    );
  }

  public async down(): Promise<void> {
    // The value stays: Postgres cannot drop one, and recorded operations use it.
  }
}
