import { MigrationInterface, QueryRunner } from 'typeorm';

/** The addresses people signed in to each cluster's nodes from. */
export class NodeAccessAddresses1790000000059 implements MigrationInterface {
  name = 'NodeAccessAddresses1790000000059';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "node_access_addresses" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "clusterId" uuid NOT NULL, "address" character varying(45) NOT NULL, "firstSeenAt" TIMESTAMP WITH TIME ZONE NOT NULL, "lastSeenAt" TIMESTAMP WITH TIME ZONE NOT NULL, "lastNode" character varying(253) NOT NULL, "lastUser" character varying(64) NOT NULL, "known" boolean NOT NULL DEFAULT false, "knownAt" TIMESTAMP WITH TIME ZONE, "knownBy" character varying(255), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_node_access_addresses" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_node_access_addresses_cluster_address" ON "node_access_addresses" ("clusterId", "address")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "node_access_addresses"`);
  }
}
