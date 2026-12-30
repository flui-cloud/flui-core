import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Applications grouped into a stack. The group is a row of its own and
 * membership is a column on what belongs to it, empty on every existing row.
 */
export class Stacks1790000000073 implements MigrationInterface {
  name = 'Stacks1790000000073';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "stacks" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "projectId" uuid NOT NULL, "clusterId" uuid NOT NULL, "name" character varying(100) NOT NULL, "slug" character varying(63) NOT NULL, "origin" character varying(16) NOT NULL, "sharedDependencies" jsonb NOT NULL DEFAULT '[]'::jsonb, "instanceDefaults" jsonb, "cloning" jsonb, "createdBy" uuid, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "deletedAt" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_stacks" PRIMARY KEY ("id"), CONSTRAINT "FK_stacks_project" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE, CONSTRAINT "FK_stacks_cluster" FOREIGN KEY ("clusterId") REFERENCES "infrastructure_clusters"("id") ON DELETE CASCADE, CONSTRAINT "FK_stacks_created_by" FOREIGN KEY ("createdBy") REFERENCES "users"("id") ON DELETE SET NULL)`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_stacks_project_slug" ON "stacks" ("projectId", "slug") WHERE "deletedAt" IS NULL`,
    );
    for (const table of ['applications', 'catalog_installs']) {
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "stackId" uuid`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "componentName" character varying(100)`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "FK_${table}_stack"`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" ADD CONSTRAINT "FK_${table}_stack" FOREIGN KEY ("stackId") REFERENCES "stacks"("id") ON DELETE SET NULL`,
      );
      await queryRunner.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_${table}_stack_component" ON "${table}" ("stackId", "componentName") WHERE "stackId" IS NOT NULL AND "deletedAt" IS NULL`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of ['catalog_installs', 'applications']) {
      await queryRunner.query(
        `DROP INDEX IF EXISTS "UQ_${table}_stack_component"`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "FK_${table}_stack"`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" DROP COLUMN IF EXISTS "componentName"`,
      );
      await queryRunner.query(
        `ALTER TABLE "${table}" DROP COLUMN IF EXISTS "stackId"`,
      );
    }
    await queryRunner.query(`DROP TABLE IF EXISTS "stacks"`);
  }
}
