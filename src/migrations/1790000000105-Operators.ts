import { MigrationInterface, QueryRunner } from 'typeorm';

/** Agents that look at a problem by themselves, and what each of them did. */
export class Operators1790000000105 implements MigrationInterface {
  name = 'Operators1790000000105';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "api_keys"
         ADD COLUMN IF NOT EXISTS "pausedAt" TIMESTAMP WITH TIME ZONE`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "agent_operators" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "ownerUserId" uuid NOT NULL,
        "keyId" uuid NOT NULL,
        "name" character varying(60) NOT NULL,
        "watches" jsonb NOT NULL DEFAULT '[]',
        "actions" jsonb NOT NULL DEFAULT '[]',
        "instructions" text,
        "connectionId" uuid,
        "provider" character varying(40),
        "model" character varying(200),
        "runsPerDay" integer NOT NULL,
        "tokensPerDay" integer NOT NULL,
        "triesPerProblem" integer NOT NULL,
        "pauseMinutes" integer NOT NULL,
        "suspendedAt" TIMESTAMP WITH TIME ZONE,
        "suspendedReason" character varying(40),
        "activeSince" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_agent_operators" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_agent_operators_key" UNIQUE ("keyId"),
        CONSTRAINT "FK_agent_operators_owner" FOREIGN KEY ("ownerUserId")
          REFERENCES "users"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_agent_operators_owner"
         ON "agent_operators" ("ownerUserId")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "agent_operator_runs" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "operatorId" uuid NOT NULL,
        "ownerUserId" uuid NOT NULL,
        "applicationId" uuid NOT NULL,
        "eventKey" character varying(200) NOT NULL,
        "problemKey" character varying(200) NOT NULL,
        "trigger" jsonb NOT NULL,
        "status" character varying(16) NOT NULL DEFAULT 'queued',
        "reason" character varying(40),
        "looked" jsonb NOT NULL DEFAULT '[]',
        "conclusion" jsonb,
        "requestId" uuid,
        "tokens" integer NOT NULL DEFAULT 0,
        "starts" integer NOT NULL DEFAULT 0,
        "claimToken" uuid,
        "leaseUntil" TIMESTAMP WITH TIME ZONE,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "startedAt" TIMESTAMP WITH TIME ZONE,
        "finishedAt" TIMESTAMP WITH TIME ZONE,
        CONSTRAINT "PK_agent_operator_runs" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_agent_operator_runs_event" UNIQUE ("operatorId", "eventKey"),
        CONSTRAINT "FK_agent_operator_runs_operator" FOREIGN KEY ("operatorId")
          REFERENCES "agent_operators"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_agent_operator_runs_application" FOREIGN KEY ("applicationId")
          REFERENCES "applications"("id") ON DELETE CASCADE
      )
    `);
    // One look at a time on one application, and one at a time for each
    // Operator, whichever copy of the API starts it.
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_agent_operator_runs_app_running"
         ON "agent_operator_runs" ("applicationId") WHERE "status" = 'running'`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_agent_operator_runs_operator_running"
         ON "agent_operator_runs" ("operatorId") WHERE "status" = 'running'`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_agent_operator_runs_app"
         ON "agent_operator_runs" ("applicationId", "createdAt")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_agent_operator_runs_owner"
         ON "agent_operator_runs" ("ownerUserId", "createdAt")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    // Their keys would be left behind without what limits them.
    await q.query(`
      UPDATE "api_keys" SET "revoked" = true
       WHERE "id" IN (SELECT "keyId" FROM "agent_operators")
    `);
    await q.query(`DROP TABLE IF EXISTS "agent_operator_runs"`);
    await q.query(`DROP TABLE IF EXISTS "agent_operators"`);
    await q.query(`ALTER TABLE "api_keys" DROP COLUMN IF EXISTS "pausedAt"`);
  }
}
