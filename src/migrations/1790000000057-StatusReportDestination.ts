import { MigrationInterface, QueryRunner } from 'typeorm';

/** Where the status report goes when the owner sends it to a pilot centre. */
export class StatusReportDestination1790000000057
  implements MigrationInterface
{
  name = 'StatusReportDestination1790000000057';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "status_report_destination" ("id" character varying(16) NOT NULL DEFAULT 'default', "url" character varying(512) NOT NULL, "encryptedToken" text NOT NULL, "turnedOnBy" character varying(255), "lastSentAt" TIMESTAMP WITH TIME ZONE, "lastOutcome" character varying(512), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_status_report_destination" PRIMARY KEY ("id"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "status_report_destination"`);
  }
}
