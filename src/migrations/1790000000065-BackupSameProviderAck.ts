import { MigrationInterface, QueryRunner } from 'typeorm';

export class BackupSameProviderAck1790000000065 implements MigrationInterface {
  name = 'BackupSameProviderAck1790000000065';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "backup_cluster_protections" ADD COLUMN IF NOT EXISTS "sameProviderAck" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TABLE "backup_destinations" DROP COLUMN IF EXISTS "offProviderAck"`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "backup_destinations" ADD COLUMN IF NOT EXISTS "offProviderAck" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TABLE "backup_cluster_protections" DROP COLUMN IF EXISTS "sameProviderAck"`,
    );
  }
}
