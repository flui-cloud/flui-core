import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Temporary copies of a stack, each in a space of its own. Applications and
 * installs say which one they were made for; empty, as on every existing row,
 * is the permanent space of the project.
 */
export class StackInstances1790000000077 implements MigrationInterface {
  name = 'StackInstances1790000000077';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "stack_instances" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "code" character varying(8) NOT NULL, "stackId" uuid, "projectId" uuid, "clusterId" uuid NOT NULL, "namespace" character varying(63) NOT NULL, "state" character varying(16) NOT NULL, "generation" integer NOT NULL DEFAULT 1, "originKey" character varying(255) NOT NULL, "origin" jsonb NOT NULL, "requestedBy" uuid, "versions" jsonb NOT NULL DEFAULT '[]', "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL, "lockToken" uuid, "lockExpiresAt" TIMESTAMP WITH TIME ZONE, "cleaningSince" TIMESTAMP WITH TIME ZONE, "remains" jsonb NOT NULL DEFAULT '[]', "removedAt" TIMESTAMP WITH TIME ZONE, "lastError" text, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_stack_instances" PRIMARY KEY ("id"), CONSTRAINT "CHK_stack_instances_project" CHECK ("projectId" IS NOT NULL OR "state" = 'removed'), CONSTRAINT "FK_stack_instances_stack" FOREIGN KEY ("stackId") REFERENCES "stacks"("id") ON DELETE SET NULL, CONSTRAINT "FK_stack_instances_project" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE SET NULL, CONSTRAINT "FK_stack_instances_cluster" FOREIGN KEY ("clusterId") REFERENCES "infrastructure_clusters"("id") ON DELETE RESTRICT, CONSTRAINT "FK_stack_instances_requested_by" FOREIGN KEY ("requestedBy") REFERENCES "users"("id") ON DELETE SET NULL)`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_stack_instances_code" ON "stack_instances" ("code")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_stack_instances_namespace" ON "stack_instances" ("namespace")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_stack_instances_origin" ON "stack_instances" ("stackId", "originKey") WHERE "cleaningSince" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_stack_instances_state_expires" ON "stack_instances" ("state", "expiresAt")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_stack_instances_project" ON "stack_instances" ("projectId")`,
    );
    for (const table of ['applications', 'catalog_installs']) {
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "stackInstanceId" uuid`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "FK_${table}_instance"`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD CONSTRAINT "FK_${table}_instance" FOREIGN KEY ("stackInstanceId") REFERENCES "stack_instances"("id") ON DELETE RESTRICT`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "CHK_${table}_instance"`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD CONSTRAINT "CHK_${table}_instance" CHECK ("stackInstanceId" IS NULL OR ("stackId" IS NULL AND "componentName" IS NOT NULL))`,
      );
      await queryRunner.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_${table}_instance_component" ON "${table}" ("stackInstanceId", "componentName") WHERE "stackInstanceId" IS NOT NULL AND "deletedAt" IS NULL`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Without their rows, what they run would pass for permanent and nothing
    // would remove it.
    const [counted] =
      (await queryRunner.query(
        `SELECT count(*)::int AS "open" FROM "stack_instances" WHERE "state" <> 'removed'`,
      )) ?? [];
    if (counted?.open > 0) {
      throw new Error(
        `${counted.open} temporary instance(s) are not removed yet, and going back would lose track of what they run. Remove them, wait until their removal is finished, then run this again.`,
      );
    }
    for (const table of ['catalog_installs', 'applications']) {
      await queryRunner.query(
        `DROP INDEX IF EXISTS "UQ_${table}_instance_component"`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "CHK_${table}_instance"`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "FK_${table}_instance"`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" DROP COLUMN IF EXISTS "stackInstanceId"`,
      );
    }
    await queryRunner.query(`DROP TABLE IF EXISTS "stack_instances"`);
  }
}
