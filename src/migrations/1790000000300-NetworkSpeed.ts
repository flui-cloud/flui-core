import { MigrationInterface, QueryRunner } from 'typeorm';

export class NetworkSpeed1790000000300 implements MigrationInterface {
  name = 'NetworkSpeed1790000000300';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE TABLE "network_live_sessions" ("scope" character varying(64) NOT NULL, "startedAt" TIMESTAMP WITH TIME ZONE NOT NULL, "askedAt" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_network_live_sessions" PRIMARY KEY ("scope"))`,
    );
    await q.query(
      `CREATE TABLE "network_samples" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "scope" character varying(64) NOT NULL, "link" character varying(512) NOT NULL, "at" TIMESTAMP WITH TIME ZONE NOT NULL, "ms" real, "spread" real, "sent" integer NOT NULL, "lost" integer NOT NULL, CONSTRAINT "PK_network_samples" PRIMARY KEY ("id"))`,
    );
    await q.query(
      `CREATE UNIQUE INDEX "UQ_network_samples_scope_at_link" ON "network_samples" ("scope", "at", "link")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "network_samples"`);
    await q.query(`DROP TABLE "network_live_sessions"`);
  }
}
