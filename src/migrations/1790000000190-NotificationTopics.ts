import { MigrationInterface, QueryRunner } from 'typeorm';

/** What each person hears about on a device, by email and when a problem is over. */
export class NotificationTopics1790000000190 implements MigrationInterface {
  name = 'NotificationTopics1790000000190';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "inbox_items" ADD COLUMN IF NOT EXISTS "about" character varying(32)`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "email_daily" (
        "userId" uuid NOT NULL,
        "topic" character varying(32) NOT NULL,
        CONSTRAINT "PK_email_daily" PRIMARY KEY ("userId", "topic"),
        CONSTRAINT "FK_email_daily_user" FOREIGN KEY ("userId")
          REFERENCES "users"("id") ON DELETE CASCADE
      )
    `);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "notification_topics" (
        "userId" uuid NOT NULL,
        "topic" character varying(32) NOT NULL,
        "on" boolean NOT NULL,
        CONSTRAINT "PK_notification_topics" PRIMARY KEY ("userId", "topic"),
        CONSTRAINT "FK_notification_topics_user" FOREIGN KEY ("userId")
          REFERENCES "users"("id") ON DELETE CASCADE
      )
    `);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "notification_settings" (
        "userId" uuid NOT NULL,
        "solved" character varying(10) NOT NULL,
        CONSTRAINT "PK_notification_settings" PRIMARY KEY ("userId"),
        CONSTRAINT "FK_notification_settings_user" FOREIGN KEY ("userId")
          REFERENCES "users"("id") ON DELETE CASCADE
      )
    `);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "email_digest" (
        "userId" uuid NOT NULL,
        "alertEventId" uuid NOT NULL,
        "topic" character varying(32) NOT NULL,
        "own" boolean NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_email_digest" PRIMARY KEY ("userId", "alertEventId"),
        CONSTRAINT "FK_email_digest_user" FOREIGN KEY ("userId")
          REFERENCES "users"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_email_digest_event" FOREIGN KEY ("alertEventId")
          REFERENCES "alert_events"("id") ON DELETE CASCADE
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "email_digest"`);
    await q.query(`DROP TABLE IF EXISTS "notification_settings"`);
    await q.query(`DROP TABLE IF EXISTS "notification_topics"`);
    await q.query(`DROP TABLE IF EXISTS "email_daily"`);
    await q.query(`ALTER TABLE "inbox_items" DROP COLUMN IF EXISTS "about"`);
  }
}
