import { MigrationInterface, QueryRunner } from 'typeorm';

/** Requests to reach the data of an application, a project or a cluster for a while. */
export class AccessRequests1790000000055 implements MigrationInterface {
  name = 'AccessRequests1790000000055';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "access_requests" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "requesterEmail" character varying(255) NOT NULL, "requesterId" character varying(64), "scopeType" character varying(16) NOT NULL, "scopeRef" character varying(255), "selector" jsonb, "scopeLabel" character varying(255) NOT NULL, "reason" text NOT NULL, "durationMinutes" integer NOT NULL, "status" character varying(16) NOT NULL DEFAULT 'pending', "decidedBy" character varying(255), "decidedAt" TIMESTAMP WITH TIME ZONE, "decisionNote" text, "grantId" uuid, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_access_requests" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_access_requests_requester" ON "access_requests" ("requesterEmail")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_access_requests_status" ON "access_requests" ("status")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "access_requests"`);
  }
}
