import { MigrationInterface, QueryRunner } from 'typeorm';

/** Builds made for temporary instances, apart from the builds that can be released, and the workflows that make them. */
export class PreviewBuilds1790000000082 implements MigrationInterface {
  name = 'PreviewBuilds1790000000082';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "preview_workflows" ("applicationId" uuid NOT NULL, "slug" character varying(255) NOT NULL, "githubRepositoryId" character varying(32) NOT NULL, "repositoryFullName" character varying(255) NOT NULL, "stackId" uuid NOT NULL, "keySealed" text NOT NULL, "branch" character varying(255) NOT NULL, "imageName" character varying(400) NOT NULL, "registryHost" character varying(255), "automatic" boolean NOT NULL DEFAULT false, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_preview_workflows" PRIMARY KEY ("applicationId"), CONSTRAINT "FK_preview_workflows_application" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE CASCADE)`,
    );
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "preview_builds" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "applicationId" uuid NOT NULL, "commitSha" character varying(40) NOT NULL, "branch" character varying(255), "pullRequest" integer, "status" character varying(16) NOT NULL, "imageRef" character varying(500), "imageDigest" character varying(80), "reportedDigest" character varying(80), "runId" character varying(32), "runUrl" character varying(1000), "event" character varying(64), "attempts" smallint NOT NULL DEFAULT 0, "askedAt" TIMESTAMP WITH TIME ZONE, "errorMessage" text, "completedAt" TIMESTAMP WITH TIME ZONE, "usedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_preview_builds" PRIMARY KEY ("id"), CONSTRAINT "FK_preview_builds_application" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE CASCADE)`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_preview_builds_commit" ON "preview_builds" ("applicationId", "commitSha") WHERE "status" IN ('requested', 'building', 'ready')`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "preview_builds"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "preview_workflows"`);
    await queryRunner.query(
      `DELETE FROM "registry_credentials" WHERE "kind" = 'preview'`,
    );
  }
}
