import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The platform update gains a step that brings cert-manager and its DNS
 * webhooks to the release's versions on existing clusters.
 *
 * Same shape as the other enum additions: Postgres cannot add a value inside a
 * transaction that then uses it, hence IF NOT EXISTS and no use here.
 */
export class CertificateStackUpgrade1790000000058
  implements MigrationInterface
{
  name = 'CertificateStackUpgrade1790000000058';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."infrastructure_operations_currentstep_enum" ADD VALUE IF NOT EXISTS 'platform_update_certificates'`,
    );
  }

  public async down(): Promise<void> {
    // Postgres cannot drop an enum value, and an operation recorded while it
    // existed would be unreadable if it could.
  }
}
