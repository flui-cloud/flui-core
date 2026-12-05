import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A signed-in demo guest sees their own things and not the showcase, which is
 * for visitors looking around. Guests enrolled before kept the grant that
 * showed it; a visitor's own grant is left alone.
 */
export class GuestsLeaveShowcase1790000000062 implements MigrationInterface {
  name = 'GuestsLeaveShowcase1790000000062';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM "iam_role_bindings" AS showcase WHERE showcase."role" = 'showcase_viewer' AND EXISTS (SELECT 1 FROM "iam_role_bindings" AS guest WHERE guest."role" = 'sandbox' AND guest."principalType" = showcase."principalType" AND guest."principalRef" = showcase."principalRef")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `INSERT INTO "iam_role_bindings" ("id", "principalType", "principalRef", "role", "scopeType", "scopeRef", "selector") SELECT uuid_generate_v4(), guest."principalType", guest."principalRef", 'showcase_viewer', 'selector', NULL, '{"tags":["showcase"]}'::jsonb FROM "iam_role_bindings" AS guest WHERE guest."role" = 'sandbox' AND NOT EXISTS (SELECT 1 FROM "iam_role_bindings" AS showcase WHERE showcase."role" = 'showcase_viewer' AND showcase."principalType" = guest."principalType" AND showcase."principalRef" = guest."principalRef")`,
    );
  }
}
