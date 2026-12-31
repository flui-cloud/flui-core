import { MigrationInterface, QueryRunner } from 'typeorm';

export class NetworkSpeedTests1790000000310 implements MigrationInterface {
  name = 'NetworkSpeedTests1790000000310';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE TABLE "network_speed_tests" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "scope" character varying(64) NOT NULL, "link" character varying(512) NOT NULL, "startedAt" TIMESTAMP WITH TIME ZONE NOT NULL, "endedAt" TIMESTAMP WITH TIME ZONE, "forth" real, "back" real, "problem" character varying(300), CONSTRAINT "PK_network_speed_tests" PRIMARY KEY ("id"))`,
    );
    await q.query(
      `CREATE INDEX "IDX_network_speed_tests_startedAt" ON "network_speed_tests" ("startedAt")`,
    );
    await q.query(
      `CREATE UNIQUE INDEX "UQ_network_speed_tests_running" ON "network_speed_tests" (("endedAt" IS NULL)) WHERE "endedAt" IS NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "network_speed_tests"`);
  }
}
