import { MigrationInterface, QueryRunner } from 'typeorm';

/** Changing the name servers of a cluster is recorded as an operation. */
export class NameServers1790000000320 implements MigrationInterface {
  name = 'NameServers1790000000320';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."infrastructure_operations_operationtype_enum" ADD VALUE IF NOT EXISTS 'change_name_servers'`,
    );
  }

  public async down(): Promise<void> {
    // Postgres cannot drop an enum value, and an operation recorded while it
    // existed would be unreadable if it could.
  }
}
