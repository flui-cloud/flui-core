import { MigrationInterface, QueryRunner } from 'typeorm';

const LIVE = `"status" IN ('requested', 'building', 'ready')`;

/**
 * Previews of pull requests of other repositories: which cluster they may run
 * on, whether their workflow is in the repository, and their images on record
 * apart, so one never stands for a commit of the repository itself.
 */
export class ForkPreviews1790000000091 implements MigrationInterface {
  name = 'ForkPreviews1790000000091';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stacks" ADD COLUMN IF NOT EXISTS "forkPreviews" jsonb`,
    );
    await queryRunner.query(
      `ALTER TABLE "preview_workflows" ADD COLUMN IF NOT EXISTS "forks" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TABLE "preview_builds" ADD COLUMN IF NOT EXISTS "fork" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TABLE "stack_pull_requests" ADD COLUMN IF NOT EXISTS "fork" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_preview_builds_commit"`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_preview_builds_commit" ON "preview_builds" ("applicationId", "commitSha") WHERE NOT "fork" AND ${LIVE}`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_preview_builds_fork_commit" ON "preview_builds" ("applicationId", "commitSha", "pullRequest") WHERE "fork" AND ${LIVE}`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // The version before takes any of these for a build of the repository.
    await queryRunner.query(`DELETE FROM "preview_builds" WHERE "fork"`);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "UQ_preview_builds_fork_commit"`,
    );
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_preview_builds_commit"`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_preview_builds_commit" ON "preview_builds" ("applicationId", "commitSha") WHERE ${LIVE}`,
    );
    await queryRunner.query(
      `ALTER TABLE "stack_pull_requests" DROP COLUMN IF EXISTS "fork"`,
    );
    await queryRunner.query(
      `ALTER TABLE "preview_builds" DROP COLUMN IF EXISTS "fork"`,
    );
    await queryRunner.query(
      `ALTER TABLE "preview_workflows" DROP COLUMN IF EXISTS "forks"`,
    );
    await queryRunner.query(
      `ALTER TABLE "stacks" DROP COLUMN IF EXISTS "forkPreviews"`,
    );
  }
}
