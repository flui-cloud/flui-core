import { MigrationInterface, QueryRunner } from 'typeorm';

/** The trial each demo guest gets, and every change an operator made to one. */
export class SandboxTrials1790000000060 implements MigrationInterface {
  name = 'SandboxTrials1790000000060';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "sandbox_trials" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "emailKey" character varying(255), "email" character varying(255), "userId" uuid, "cohort" character varying(16) NOT NULL, "days" integer NOT NULL, "state" character varying(16) NOT NULL, "invitedBy" uuid, "invitedAt" TIMESTAMP WITH TIME ZONE, "note" text, "startedAt" TIMESTAMP WITH TIME ZONE, "endsAt" TIMESTAMP WITH TIME ZONE, "endedAt" TIMESTAMP WITH TIME ZONE, "remindersSent" integer array NOT NULL DEFAULT '{}', "endNoticeAt" TIMESTAMP WITH TIME ZONE, "stoppedAppIds" uuid array NOT NULL DEFAULT '{}', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_sandbox_trials" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_sandbox_trials_email_key" ON "sandbox_trials" ("emailKey")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_sandbox_trials_user" ON "sandbox_trials" ("userId")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_sandbox_trials_state_ends" ON "sandbox_trials" ("state", "endsAt")`,
    );
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "sandbox_trial_extensions" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "trialId" uuid NOT NULL, "byUserId" uuid, "kind" character varying(16) NOT NULL, "previousDays" integer NOT NULL, "newDays" integer NOT NULL, "previousEndsAt" TIMESTAMP WITH TIME ZONE, "newEndsAt" TIMESTAMP WITH TIME ZONE, "note" text, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_sandbox_trial_extensions" PRIMARY KEY ("id"), CONSTRAINT "FK_sandbox_trial_extensions_trial" FOREIGN KEY ("trialId") REFERENCES "sandbox_trials"("id") ON DELETE CASCADE)`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_sandbox_trial_extensions_trial" ON "sandbox_trial_extensions" ("trialId")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "sandbox_trial_extensions"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "sandbox_trials"`);
  }
}
