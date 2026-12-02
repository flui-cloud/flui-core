import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Rotating the installation's SSH CA is an operation of its own: every node
 * trusts both keys, the new one starts signing, then every node trusts it alone.
 */
export class SshCaRotation1790000000054 implements MigrationInterface {
  name = 'SshCaRotation1790000000054';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."infrastructure_operations_operationtype_enum" ADD VALUE IF NOT EXISTS 'rotate_ssh_ca'`,
    );
    for (const step of [
      'ssh_ca_trust_both',
      'ssh_ca_await_promotion',
      'ssh_ca_promote',
      'ssh_ca_trust_new',
    ]) {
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
