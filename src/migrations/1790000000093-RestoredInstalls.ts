import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * What an install made from a backup takes of its catalog entry: the one
 * database of it, the image the backup was taken from and the room it needs.
 * And which worker carries a restore, so that two never do at once.
 */
export class RestoredInstalls1790000000093 implements MigrationInterface {
  name = 'RestoredInstalls1790000000093';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "catalog_installs" ADD COLUMN IF NOT EXISTS "restored" jsonb`,
    );
    await queryRunner.query(
      `ALTER TABLE "restore_jobs" ADD COLUMN IF NOT EXISTS "turn" uuid`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "restore_jobs" DROP COLUMN IF EXISTS "turn"`,
    );
    await queryRunner.query(
      `ALTER TABLE "catalog_installs" DROP COLUMN IF EXISTS "restored"`,
    );
  }
}
