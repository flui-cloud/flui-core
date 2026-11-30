import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Sign-in mail for identity installs from the catalog: one email provider row
 * per install, sends counted per install, and a category long enough to name
 * the install a message came from.
 */
export class AppIdentityEmail1790000000053 implements MigrationInterface {
  name = 'AppIdentityEmail1790000000053';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "app_identity_email_provider" ("installId" uuid NOT NULL, "providerId" character varying(64), "endpoint" character varying(2048), "encryptedSigningKey" text, "active" boolean NOT NULL DEFAULT false, "reason" character varying(64), "lastSyncAt" TIMESTAMP WITH TIME ZONE, "lastSyncError" text, "lastDeliveryAt" TIMESTAMP WITH TIME ZONE, "lastErrorAt" TIMESTAMP WITH TIME ZONE, "lastError" text, "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_app_identity_email_provider" PRIMARY KEY ("installId"))`,
    );
    await queryRunner.query(
      `ALTER TABLE "identity_email_sends" ADD COLUMN IF NOT EXISTS "installId" uuid`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_identity_email_sends_install" ON "identity_email_sends" ("installId", "sentAt")`,
    );
    await queryRunner.query(
      `ALTER TABLE "mail_events" ALTER COLUMN "category" TYPE character varying(64)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "mail_events" SET "category" = 'identity' WHERE "category" LIKE 'identity:%'`,
    );
    await queryRunner.query(
      `ALTER TABLE "mail_events" ALTER COLUMN "category" TYPE character varying(32)`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_identity_email_sends_install"`,
    );
    await queryRunner.query(
      `ALTER TABLE "identity_email_sends" DROP COLUMN IF EXISTS "installId"`,
    );
    await queryRunner.query(
      `DROP TABLE IF EXISTS "app_identity_email_provider"`,
    );
  }
}
