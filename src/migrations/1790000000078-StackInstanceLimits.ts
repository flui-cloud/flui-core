import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * How many temporary instances there may be and what each may use: for the
 * installation, lower for a project, and as they were for each instance made.
 * Every column is empty on the rows there are.
 */
export class StackInstanceLimits1790000000078 implements MigrationInterface {
  name = 'StackInstanceLimits1790000000078';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "stack_instance_settings" ("id" smallint NOT NULL, "limits" jsonb NOT NULL DEFAULT '{}', "updatedBy" uuid, "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_stack_instance_settings" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "instanceLimits" jsonb`,
    );
    await queryRunner.query(
      `ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "dependencyChoices" jsonb NOT NULL DEFAULT '[]'`,
    );
    for (const column of ['reserved', 'ceiling']) {
      await queryRunner.query(
        `ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "${column}" jsonb`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const column of ['ceiling', 'reserved', 'dependencyChoices']) {
      await queryRunner.query(
        `ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "${column}"`,
      );
    }
    await queryRunner.query(
      `ALTER TABLE "projects" DROP COLUMN IF EXISTS "instanceLimits"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "stack_instance_settings"`);
  }
}
