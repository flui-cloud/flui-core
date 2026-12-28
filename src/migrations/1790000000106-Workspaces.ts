import { MigrationInterface, QueryRunner } from 'typeorm';

/** Personal Workspaces, what keeps each of them on, and their scheduled jobs. */
export class Workspaces1790000000106 implements MigrationInterface {
  name = 'Workspaces1790000000106';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "workspaces" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "ownerUserId" uuid,
        "ownerRoles" jsonb NOT NULL DEFAULT '{}',
        "clusterId" uuid NOT NULL,
        "name" character varying(60) NOT NULL,
        "namespace" character varying(63) NOT NULL,
        "uid" integer NOT NULL,
        "size" character varying(16) NOT NULL,
        "filesGb" integer NOT NULL,
        "sizeHeld" boolean,
        "status" character varying(16) NOT NULL DEFAULT 'stopped',
        "reason" character varying(40),
        "statusSince" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "generation" integer NOT NULL DEFAULT 0,
        "startSeconds" integer,
        "idleMinutes" integer NOT NULL,
        "keepOn" boolean NOT NULL DEFAULT false,
        "lastUsedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "activity" jsonb,
        "keyId" uuid,
        "jobsPausedAt" TIMESTAMP WITH TIME ZONE,
        "blockedAt" TIMESTAMP WITH TIME ZONE,
        "backupDestinationId" uuid,
        "lastBackupAt" TIMESTAMP WITH TIME ZONE,
        "lastBackupError" character varying(280),
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_workspaces" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_workspaces_namespace" UNIQUE ("namespace"),
        CONSTRAINT "UQ_workspaces_uid" UNIQUE ("clusterId", "uid"),
        CONSTRAINT "FK_workspaces_backup_destination" FOREIGN KEY ("backupDestinationId")
          REFERENCES "backup_destinations"("id") ON DELETE SET NULL,
        CONSTRAINT "FK_workspaces_owner" FOREIGN KEY ("ownerUserId")
          REFERENCES "users"("id") ON DELETE SET NULL,
        CONSTRAINT "FK_workspaces_cluster" FOREIGN KEY ("clusterId")
          REFERENCES "infrastructure_clusters"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_workspaces_owner" ON "workspaces" ("ownerUserId")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "workspace_projects" (
        "workspaceId" uuid NOT NULL,
        "projectId" uuid NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_workspace_projects" PRIMARY KEY ("workspaceId", "projectId"),
        CONSTRAINT "FK_workspace_projects_workspace" FOREIGN KEY ("workspaceId")
          REFERENCES "workspaces"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_workspace_projects_project" FOREIGN KEY ("projectId")
          REFERENCES "projects"("id") ON DELETE CASCADE
      )
    `);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "workspace_uses" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "workspaceId" uuid NOT NULL,
        "kind" character varying(16) NOT NULL,
        "ref" character varying(100) NOT NULL,
        "until" TIMESTAMP WITH TIME ZONE NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_workspace_uses" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_workspace_uses_ref" UNIQUE ("workspaceId", "kind", "ref"),
        CONSTRAINT "FK_workspace_uses_workspace" FOREIGN KEY ("workspaceId")
          REFERENCES "workspaces"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_workspace_uses_until"
         ON "workspace_uses" ("workspaceId", "until")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "workspace_jobs" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "workspaceId" uuid NOT NULL,
        "name" character varying(60) NOT NULL,
        "command" text NOT NULL,
        "folder" character varying(300) NOT NULL DEFAULT '/work',
        "cron" character varying(100) NOT NULL,
        "timezone" character varying(64) NOT NULL,
        "enabled" boolean NOT NULL DEFAULT true,
        "revision" integer NOT NULL DEFAULT 1,
        "lateMinutes" integer NOT NULL,
        "timeoutMinutes" integer NOT NULL,
        "nextAt" TIMESTAMP WITH TIME ZONE,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_workspace_jobs" PRIMARY KEY ("id"),
        CONSTRAINT "FK_workspace_jobs_workspace" FOREIGN KEY ("workspaceId")
          REFERENCES "workspaces"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_workspace_jobs_workspace" ON "workspace_jobs" ("workspaceId")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_workspace_jobs_next" ON "workspace_jobs" ("nextAt")`,
    );
    // One row for one appointment: whoever writes it first keeps it, however
    // many copies of the API wake up for the same minute.
    await q.query(`
      CREATE TABLE IF NOT EXISTS "workspace_job_runs" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "jobId" uuid NOT NULL,
        "workspaceId" uuid NOT NULL,
        "revision" integer NOT NULL,
        "dueAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "status" character varying(16) NOT NULL DEFAULT 'waiting',
        "reason" character varying(40),
        "skipped" integer NOT NULL DEFAULT 0,
        "tries" integer NOT NULL DEFAULT 0,
        "exitCode" integer,
        "startedAt" TIMESTAMP WITH TIME ZONE,
        "finishedAt" TIMESTAMP WITH TIME ZONE,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_workspace_job_runs" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_workspace_job_runs_due" UNIQUE ("jobId", "dueAt"),
        CONSTRAINT "FK_workspace_job_runs_job" FOREIGN KEY ("jobId")
          REFERENCES "workspace_jobs"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_workspace_job_runs_open"
         ON "workspace_job_runs" ("workspaceId", "status")`,
    );
    // Copies outlive the Workspace they were made of: "sourceId" names it still.
    await q.query(`
      CREATE TABLE IF NOT EXISTS "workspace_copies" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "ownerUserId" uuid NOT NULL,
        "workspaceId" uuid,
        "sourceId" uuid NOT NULL,
        "sourceName" character varying(60) NOT NULL,
        "destinationId" uuid NOT NULL,
        "status" character varying(16) NOT NULL DEFAULT 'running',
        "trigger" character varying(16) NOT NULL,
        "snapshotId" character varying(64),
        "sizeBytes" bigint,
        "seenAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "finishedAt" TIMESTAMP WITH TIME ZONE,
        "returnStatus" character varying(16),
        "returnFolder" character varying(100),
        "returnWorkspaceId" uuid,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_workspace_copies" PRIMARY KEY ("id"),
        CONSTRAINT "FK_workspace_copies_owner" FOREIGN KEY ("ownerUserId")
          REFERENCES "users"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_workspace_copies_workspace" FOREIGN KEY ("workspaceId")
          REFERENCES "workspaces"("id") ON DELETE SET NULL,
        CONSTRAINT "FK_workspace_copies_destination" FOREIGN KEY ("destinationId")
          REFERENCES "backup_destinations"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_workspace_copies_owner" ON "workspace_copies" ("ownerUserId", "createdAt")`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_workspace_copies_running"
         ON "workspace_copies" ("sourceId") WHERE "status" = 'running'`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`
      UPDATE "api_keys" SET "revoked" = true
       WHERE "id" IN (SELECT "keyId" FROM "workspaces" WHERE "keyId" IS NOT NULL)
    `);
    await q.query(`DROP TABLE IF EXISTS "workspace_copies"`);
    await q.query(`DROP TABLE IF EXISTS "workspace_job_runs"`);
    await q.query(`DROP TABLE IF EXISTS "workspace_jobs"`);
    await q.query(`DROP TABLE IF EXISTS "workspace_uses"`);
    await q.query(`DROP TABLE IF EXISTS "workspace_projects"`);
    await q.query(`DROP TABLE IF EXISTS "workspaces"`);
  }
}
