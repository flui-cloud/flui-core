import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * An approval becomes a command Flui carries out. Requests raised before this
 * kept no arguments and no deadline for the "yes", so nothing could run them
 * as they were read: they lapse, and the agent asks again. Standing
 * permissions stay as they are, on the actions they already named.
 */
export class AgentCommands1790000000100 implements MigrationInterface {
  name = 'AgentCommands1790000000100';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "action_proposals"
        ADD COLUMN IF NOT EXISTS "operationKey" varchar,
        ADD COLUMN IF NOT EXISTS "argumentsSealed" text,
        ADD COLUMN IF NOT EXISTS "parameters" jsonb,
        ADD COLUMN IF NOT EXISTS "target" jsonb,
        ADD COLUMN IF NOT EXISTS "requester" jsonb,
        ADD COLUMN IF NOT EXISTS "confirmByName" boolean NOT NULL DEFAULT false
    `);
    await q.query(
      `UPDATE "action_proposals" SET "status" = 'EXPIRED' WHERE "status" IN ('PENDING', 'APPROVED')`,
    );
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_action_proposals_open"
        ON "action_proposals" ("ownerUserId", COALESCE("keyId", ''), "argsDigest", COALESCE("operationKey", ''))
        WHERE "status" = 'PENDING'
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_action_proposals_operation_key"
        ON "action_proposals" ("ownerUserId", COALESCE("keyId", ''), "operationKey")
        WHERE "operationKey" IS NOT NULL
    `);
    await q.query(`
      ALTER TABLE "agent_concessions"
        ADD COLUMN IF NOT EXISTS "limits" jsonb,
        ADD COLUMN IF NOT EXISTS "target" jsonb,
        ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP WITH TIME ZONE
    `);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "agent_commands" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "proposalId" uuid NOT NULL,
        "ownerUserId" varchar NOT NULL,
        "keyId" varchar,
        "action" varchar NOT NULL,
        "grantId" varchar NOT NULL,
        "deciderRoles" jsonb,
        "status" varchar NOT NULL DEFAULT 'AUTHORIZED',
        "reason" varchar,
        "message" text,
        "operationId" uuid,
        "observed" jsonb,
        "resultSealed" text,
        "collectedAt" TIMESTAMP WITH TIME ZONE,
        "consentExpiresAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "claimToken" uuid,
        "leaseUntil" TIMESTAMP WITH TIME ZONE,
        "dispatchedAt" TIMESTAMP WITH TIME ZONE,
        "finishedAt" TIMESTAMP WITH TIME ZONE,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_agent_commands" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_agent_commands_proposal" UNIQUE ("proposalId"),
        CONSTRAINT "FK_agent_commands_proposal" FOREIGN KEY ("proposalId")
          REFERENCES "action_proposals"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_agent_commands_due" ON "agent_commands" ("status", "leaseUntil")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_agent_commands_owner" ON "agent_commands" ("ownerUserId", "createdAt")`,
    );
    await q.query(
      `ALTER TABLE "infrastructure_operations" ADD COLUMN IF NOT EXISTS "commandId" uuid`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_infrastructure_operations_command" ON "infrastructure_operations" ("commandId") WHERE "commandId" IS NOT NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "infrastructure_operations" DROP COLUMN IF EXISTS "commandId"`,
    );
    await q.query(`DROP TABLE IF EXISTS "agent_commands"`);
    // The release before this one spends an APPROVED row on the next retry, and
    // these were already carried out.
    await q.query(
      `UPDATE "action_proposals" SET "status" = 'CONSUMED' WHERE "status" IN ('APPROVED', 'EXPIRED')`,
    );
    await q.query(`DROP INDEX IF EXISTS "UQ_action_proposals_operation_key"`);
    await q.query(`DROP INDEX IF EXISTS "UQ_action_proposals_open"`);
    for (const column of [
      'confirmByName',
      'requester',
      'target',
      'parameters',
      'argumentsSealed',
      'operationKey',
    ]) {
      await q.query(
        `ALTER TABLE "action_proposals" DROP COLUMN IF EXISTS "${column}"`,
      );
    }
    // A limit or an end date the older release cannot read would turn a narrow
    // permission into a wide one.
    await q.query(
      `UPDATE "agent_concessions" SET "revokedAt" = now() WHERE "revokedAt" IS NULL AND ("limits" IS NOT NULL OR "expiresAt" IS NOT NULL)`,
    );
    for (const column of ['expiresAt', 'target', 'limits']) {
      await q.query(
        `ALTER TABLE "agent_concessions" DROP COLUMN IF EXISTS "${column}"`,
      );
    }
  }
}
