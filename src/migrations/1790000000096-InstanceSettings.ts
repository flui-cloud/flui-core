import { MigrationInterface, QueryRunner } from 'typeorm';

/** What was chosen for a temporary instance when it was made: its network, and whether its addresses ask for a sign-in. */
export class InstanceSettings1790000000096 implements MigrationInterface {
  name = 'InstanceSettings1790000000096';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "settings" jsonb`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "settings"`,
    );
  }
}
