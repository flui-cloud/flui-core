import { MigrationInterface, QueryRunner } from 'typeorm';

/** Where the storage of a key is, beside the key. */
export class StorageKeySettings1790000000350 implements MigrationInterface {
  name = 'StorageKeySettings1790000000350';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "api_tokens" ADD COLUMN IF NOT EXISTS "settings" jsonb`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "api_tokens" DROP COLUMN IF EXISTS "settings"`);
  }
}
