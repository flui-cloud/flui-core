import { MigrationInterface, QueryRunner } from 'typeorm';

/** The storages Flui was told to forget, with the password of their backups. */
export class KeptDestinations1790000000330 implements MigrationInterface {
  name = 'KeptDestinations1790000000330';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "backup_kept_destinations" (
        "id" uuid NOT NULL,
        "userId" uuid NOT NULL,
        "place" text NOT NULL,
        "passphraseEncrypted" text,
        "destination" jsonb NOT NULL,
        "records" jsonb NOT NULL,
        "keptAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_backup_kept_destinations" PRIMARY KEY ("id")
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_backup_kept_destinations_place" ON "backup_kept_destinations" ("place")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "backup_kept_destinations"`);
  }
}
