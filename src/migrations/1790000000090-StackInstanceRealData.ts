import { MigrationInterface, QueryRunner } from 'typeorm';

/** Who asked for the data of the original in a temporary instance, and what they confirmed. Empty on the rows there are. */
export class StackInstanceRealData1790000000090 implements MigrationInterface {
  name = 'StackInstanceRealData1790000000090';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "realData" jsonb`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "realData"`,
    );
  }
}
