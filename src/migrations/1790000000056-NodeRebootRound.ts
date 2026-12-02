import { MigrationInterface, QueryRunner } from 'typeorm';

/** A round of node reboots inside a maintenance window is recorded as an operation. */
export class NodeRebootRound1790000000056 implements MigrationInterface {
  name = 'NodeRebootRound1790000000056';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."infrastructure_operations_operationtype_enum" ADD VALUE IF NOT EXISTS 'node_reboot_round'`,
    );
  }

  public async down(): Promise<void> {
    // Postgres cannot drop an enum value, and an operation recorded while it
    // existed would be unreadable if it could.
  }
}
