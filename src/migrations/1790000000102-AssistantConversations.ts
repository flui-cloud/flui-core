import { MigrationInterface, QueryRunner } from 'typeorm';

/** Chats with the Assistant belong to a person, not to the browser they used. */
export class AssistantConversations1790000000102 implements MigrationInterface {
  name = 'AssistantConversations1790000000102';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "assistant_conversations" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "ownerUserId" uuid NOT NULL,
        "projectId" uuid,
        "titleSealed" text NOT NULL,
        "stateSealed" text,
        "waiting" boolean NOT NULL DEFAULT false,
        "busyUntil" TIMESTAMP WITH TIME ZONE,
        "lastUsedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_assistant_conversations" PRIMARY KEY ("id"),
        CONSTRAINT "FK_assistant_conversations_owner" FOREIGN KEY ("ownerUserId")
          REFERENCES "users"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_assistant_conversations_project" FOREIGN KEY ("projectId")
          REFERENCES "projects"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_assistant_conversations_owner"
         ON "assistant_conversations" ("ownerUserId", "lastUsedAt")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "assistant_conversations"`);
  }
}
