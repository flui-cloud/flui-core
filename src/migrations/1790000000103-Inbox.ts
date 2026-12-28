import { MigrationInterface, QueryRunner } from 'typeorm';

/** What a person has to know or answer, kept for them and not for a browser. */
export class Inbox1790000000103 implements MigrationInterface {
  name = 'Inbox1790000000103';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "inbox_items" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "recipientUserId" uuid NOT NULL,
        "topicKey" character varying(200) NOT NULL,
        "kind" character varying(16) NOT NULL,
        "state" character varying(16) NOT NULL,
        "stage" smallint NOT NULL,
        "round" TIMESTAMP WITH TIME ZONE NOT NULL,
        "openUntil" TIMESTAMP WITH TIME ZONE,
        "tone" character varying(16) NOT NULL,
        "title" character varying(200) NOT NULL,
        "body" character varying(400),
        "link" character varying(300),
        "linkLabel" character varying(60),
        "applicationId" uuid,
        "projectId" uuid,
        "clusterId" uuid,
        "needs" jsonb,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "changedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "readAt" TIMESTAMP WITH TIME ZONE,
        "archivedAt" TIMESTAMP WITH TIME ZONE,
        "removedAt" TIMESTAMP WITH TIME ZONE,
        CONSTRAINT "PK_inbox_items" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_inbox_items_topic" UNIQUE ("topicKey", "recipientUserId"),
        CONSTRAINT "FK_inbox_items_recipient" FOREIGN KEY ("recipientUserId")
          REFERENCES "users"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_inbox_items_recipient"
         ON "inbox_items" ("recipientUserId", "changedAt")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_inbox_items_changed"
         ON "inbox_items" ("changedAt")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "inbox_items"`);
  }
}
