import { MigrationInterface, QueryRunner } from 'typeorm';

/** The browsers a person asked to be told on, each tied to one sign-in. */
export class PushDevices1790000000104 implements MigrationInterface {
  name = 'PushDevices1790000000104';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "push_devices" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "userId" uuid NOT NULL,
        "sessionId" uuid NOT NULL,
        "endpointHash" character varying(64) NOT NULL,
        "targetSealed" text NOT NULL,
        "everything" boolean NOT NULL DEFAULT false,
        "goneAt" TIMESTAMP WITH TIME ZONE,
        "windowStart" TIMESTAMP WITH TIME ZONE,
        "windowCount" integer NOT NULL DEFAULT 0,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_push_devices" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_push_devices_session" UNIQUE ("sessionId"),
        CONSTRAINT "UQ_push_devices_endpoint" UNIQUE ("endpointHash"),
        CONSTRAINT "FK_push_devices_user" FOREIGN KEY ("userId")
          REFERENCES "users"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_push_devices_session" FOREIGN KEY ("sessionId")
          REFERENCES "web_sessions"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_push_devices_user"
         ON "push_devices" ("userId")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "push_devices"`);
  }
}
