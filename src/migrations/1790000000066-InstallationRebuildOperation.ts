import { MigrationInterface, QueryRunner } from 'typeorm';

const STEPS = [
  'rebuild_apply',
  'rebuild_login',
  'rebuild_ssh_ca',
  'rebuild_zones',
  'rebuild_plan',
  'rebuild_applications',
  'rebuild_verify',
  'rebuild_close',
  'ssh_ca_hand_over',
];

/**
 * The rebuild of a lost installation becomes an operation of the new one, so
 * it can be followed and resumed from any computer that reaches it; so does
 * the handover of the SSH CA to the new installation, one of its steps.
 *
 * Same shape as the other enum additions: Postgres cannot add a value inside a
 * transaction that then uses it, hence IF NOT EXISTS and no use here.
 */
export class InstallationRebuildOperation1790000000066
  implements MigrationInterface
{
  name = 'InstallationRebuildOperation1790000000066';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."infrastructure_operations_operationtype_enum" ADD VALUE IF NOT EXISTS 'rebuild_installation'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."infrastructure_operations_operationtype_enum" ADD VALUE IF NOT EXISTS 'hand_over_ssh_ca'`,
    );
    for (const step of STEPS) {
      await queryRunner.query(
        `ALTER TYPE "public"."infrastructure_operations_currentstep_enum" ADD VALUE IF NOT EXISTS '${step}'`,
      );
    }
  }

  public async down(): Promise<void> {
    // Postgres cannot drop an enum value, and an operation recorded while it
    // existed would be unreadable if it could.
  }
}
