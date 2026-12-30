import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * What Flui does by itself for the pull requests of a stack, off until somebody
 * turns it on, and how far it is with each one: a table, because it outlives
 * the instance and there is something to remember when none was made.
 */
export class StackPreviews1790000000087 implements MigrationInterface {
  name = 'StackPreviews1790000000087';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "stacks" ADD COLUMN IF NOT EXISTS "previews" jsonb`,
    );
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "stack_pull_requests" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "stackId" uuid NOT NULL, "githubRepositoryId" character varying(32) NOT NULL, "repositoryFullName" character varying(255) NOT NULL, "number" integer NOT NULL, "open" boolean NOT NULL, "headSha" character varying(40) NOT NULL, "settledSha" character varying(40), "wantedAs" character varying(16), "askedBy" uuid, "work" jsonb, "instanceId" uuid, "note" text, "retryAt" TIMESTAMP WITH TIME ZONE, "lockToken" uuid, "lockExpiresAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_stack_pull_requests" PRIMARY KEY ("id"), CONSTRAINT "FK_stack_pull_requests_stack" FOREIGN KEY ("stackId") REFERENCES "stacks"("id") ON DELETE CASCADE, CONSTRAINT "FK_stack_pull_requests_asked_by" FOREIGN KEY ("askedBy") REFERENCES "users"("id") ON DELETE SET NULL)`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_stack_pull_requests" ON "stack_pull_requests" ("stackId", "githubRepositoryId", "number")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "stack_pull_requests"`);
    await queryRunner.query(
      `ALTER TABLE "stacks" DROP COLUMN IF EXISTS "previews"`,
    );
  }
}
