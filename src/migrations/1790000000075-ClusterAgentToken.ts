import { MigrationInterface, QueryRunner } from 'typeorm';

/** The token workers join a cluster with; empty on clusters where they share the servers' one. */
export class ClusterAgentToken1790000000075 implements MigrationInterface {
  name = 'ClusterAgentToken1790000000075';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "infrastructure_clusters" ADD COLUMN IF NOT EXISTS "k3sAgentTokenEncrypted" text`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "infrastructure_clusters" DROP COLUMN IF EXISTS "k3sAgentTokenEncrypted"`,
    );
  }
}
