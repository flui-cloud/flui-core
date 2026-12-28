import { MigrationInterface, QueryRunner } from 'typeorm';

const TYPES = ['create_stack_instance', 'update_stack_instance'];

/** What it takes to make, update and resume a temporary instance. Empty on the rows there are. */
export class StackInstanceWork1790000000083 implements MigrationInterface {
  name = 'StackInstanceWork1790000000083';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "answersSealed" text, ADD COLUMN IF NOT EXISTS "dataCheckedAt" timestamptz`,
    );
    for (const type of TYPES) {
      await queryRunner.query(
        `ALTER TYPE "public"."infrastructure_operations_operationtype_enum" ADD VALUE IF NOT EXISTS '${type}'`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "dataCheckedAt", DROP COLUMN IF EXISTS "answersSealed"`,
    );
    // The enum values stay: Postgres cannot drop one, and recorded operations use them.
  }
}
