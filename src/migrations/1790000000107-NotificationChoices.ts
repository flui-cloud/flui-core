import { MigrationInterface, QueryRunner } from 'typeorm';

/** What each person wants to be told on their devices, and what already rang. */
export class NotificationChoices1790000000107 implements MigrationInterface {
  name = 'NotificationChoices1790000000107';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "inbox_items"
        ADD COLUMN IF NOT EXISTS "rings" character varying(8),
        ADD COLUMN IF NOT EXISTS "foldKey" character varying(200),
        ADD COLUMN IF NOT EXISTS "rangAt" TIMESTAMP WITH TIME ZONE,
        ADD COLUMN IF NOT EXISTS "rangAs" smallint
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_infrastructure_operations_person" ON "infrastructure_operations" ("userId", "createdAt")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_infrastructure_operations_thing" ON "infrastructure_operations" (COALESCE("resourceId", "resourceName", "metadata"->>'policyId'), "operationType", "createdAt")`,
    );
    await q.query(`
      ALTER TABLE "push_devices"
        ADD COLUMN IF NOT EXISTS "names" boolean NOT NULL DEFAULT true
    `);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "notification_choices" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "userId" uuid NOT NULL,
        "applicationId" uuid,
        "projectId" uuid,
        "level" character varying(10) NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_notification_choices" PRIMARY KEY ("id"),
        CONSTRAINT "CK_notification_choices_one"
          CHECK (num_nonnulls("applicationId", "projectId") = 1),
        CONSTRAINT "UQ_notification_choices_application" UNIQUE ("userId", "applicationId"),
        CONSTRAINT "UQ_notification_choices_project" UNIQUE ("userId", "projectId"),
        CONSTRAINT "FK_notification_choices_user" FOREIGN KEY ("userId")
          REFERENCES "users"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_notification_choices_application" FOREIGN KEY ("applicationId")
          REFERENCES "applications"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_notification_choices_project" FOREIGN KEY ("projectId")
          REFERENCES "projects"("id") ON DELETE CASCADE
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "notification_choices"`);
    await q.query(`ALTER TABLE "push_devices" DROP COLUMN IF EXISTS "names"`);
    await q.query(`
      ALTER TABLE "inbox_items"
        DROP COLUMN IF EXISTS "rings",
        DROP COLUMN IF EXISTS "foldKey",
        DROP COLUMN IF EXISTS "rangAt",
        DROP COLUMN IF EXISTS "rangAs"
    `);
    await q.query(
      `DROP INDEX IF EXISTS "IDX_infrastructure_operations_person"`,
    );
    await q.query(`DROP INDEX IF EXISTS "IDX_infrastructure_operations_thing"`);
  }
}
