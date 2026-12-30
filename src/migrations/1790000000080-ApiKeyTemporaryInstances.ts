import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A key may be limited to temporary instances. Empty, as on every existing key,
 * is no such limit.
 */
export class ApiKeyTemporaryInstances1790000000080
  implements MigrationInterface
{
  name = 'ApiKeyTemporaryInstances1790000000080';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "temporaryInstancesOnly" boolean`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Without the column a limited key would reach everything its owner does.
    await queryRunner.query(
      `UPDATE "api_keys" SET "revoked" = true WHERE "temporaryInstancesOnly"`,
    );
    await queryRunner.query(
      `ALTER TABLE "api_keys" DROP COLUMN IF EXISTS "temporaryInstancesOnly"`,
    );
  }
}
