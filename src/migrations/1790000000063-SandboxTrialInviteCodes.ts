import { MigrationInterface, QueryRunner } from 'typeorm';

export class SandboxTrialInviteCodes1790000000063
  implements MigrationInterface
{
  name = 'SandboxTrialInviteCodes1790000000063';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "sandbox_trials" ADD COLUMN IF NOT EXISTS "inviteCodeHash" character varying(64)`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_sandbox_trials_invite_code" ON "sandbox_trials" ("inviteCodeHash")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "uq_sandbox_trials_invite_code"`,
    );
    await queryRunner.query(
      `ALTER TABLE "sandbox_trials" DROP COLUMN IF EXISTS "inviteCodeHash"`,
    );
  }
}
