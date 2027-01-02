import { MigrationInterface, QueryRunner } from 'typeorm';

/** Where a catalog install that stopped short goes on from. */
export class InstallResume1790000000501 implements MigrationInterface {
  name = 'InstallResume1790000000501';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "catalog_installs" ADD COLUMN IF NOT EXISTS "resume" jsonb`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "catalog_installs" DROP COLUMN IF EXISTS "resume"`,
    );
  }
}
