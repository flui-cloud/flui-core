import { MigrationInterface, QueryRunner } from 'typeorm';

/** What a stack was when a temporary instance was copied from it. Empty on the rows there are. */
export class StackInstanceSnapshot1790000000081 implements MigrationInterface {
  name = 'StackInstanceSnapshot1790000000081';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "snapshotSealed" text`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "snapshotSealed"`,
    );
  }
}
