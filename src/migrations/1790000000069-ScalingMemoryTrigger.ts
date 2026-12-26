import { MigrationInterface, QueryRunner } from 'typeorm';

/** The share of memory in use at which a scaling group adds a node; null is off. */
export class ScalingMemoryTrigger1790000000069 implements MigrationInterface {
  name = 'ScalingMemoryTrigger1790000000069';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "infrastructure_scaling_groups" ADD COLUMN IF NOT EXISTS "memoryTriggerPercent" integer`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "infrastructure_scaling_groups" DROP COLUMN IF EXISTS "memoryTriggerPercent"`,
    );
  }
}
