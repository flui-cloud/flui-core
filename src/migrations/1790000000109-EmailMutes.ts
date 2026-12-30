import { MigrationInterface, QueryRunner } from 'typeorm';

/** What each person chose not to be emailed about. */
export class EmailMutes1790000000109 implements MigrationInterface {
  name = 'EmailMutes1790000000109';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "email_mutes" (
        "userId" uuid NOT NULL,
        "topic" character varying(32) NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_email_mutes" PRIMARY KEY ("userId", "topic"),
        CONSTRAINT "FK_email_mutes_user" FOREIGN KEY ("userId")
          REFERENCES "users"("id") ON DELETE CASCADE
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "email_mutes"`);
  }
}
