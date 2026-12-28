import { MigrationInterface, QueryRunner } from 'typeorm';

/** Who is signed in to the dashboard, kept by Flui instead of by the page. */
export class WebSessions1790000000101 implements MigrationInterface {
  name = 'WebSessions1790000000101';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "web_sessions" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "secretHash" varchar NOT NULL,
        "userId" uuid NOT NULL,
        "clientId" varchar,
        "accessTokenSealed" text,
        "refreshTokenSealed" text,
        "accessExpiresAt" TIMESTAMP WITH TIME ZONE,
        "renewedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "renewingUntil" TIMESTAMP WITH TIME ZONE,
        "device" varchar NOT NULL,
        "lastSeenAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "endedAt" TIMESTAMP WITH TIME ZONE,
        "endedReason" varchar,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_web_sessions" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_web_sessions_secret" UNIQUE ("secretHash"),
        CONSTRAINT "FK_web_sessions_user" FOREIGN KEY ("userId")
          REFERENCES "users"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_web_sessions_user" ON "web_sessions" ("userId")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "web_sign_ins" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "stateHash" varchar NOT NULL,
        "browserHash" varchar NOT NULL,
        "secretsSealed" text NOT NULL,
        "clientId" varchar NOT NULL,
        "redirectUri" varchar NOT NULL,
        "returnTo" varchar(2048) NOT NULL,
        "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        CONSTRAINT "PK_web_sign_ins" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_web_sign_ins_state" UNIQUE ("stateHash")
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "web_sign_ins"`);
    await q.query(`DROP TABLE IF EXISTS "web_sessions"`);
  }
}
