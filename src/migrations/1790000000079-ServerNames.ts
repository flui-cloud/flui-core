import { MigrationInterface, QueryRunner } from 'typeorm';

/** What the name of a server last resolved to, so a name server that does not answer opens nothing. */
export class ServerNames1790000000079 implements MigrationInterface {
  name = 'ServerNames1790000000079';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "server_names" ("host" character varying(255) NOT NULL, "addresses" jsonb NOT NULL, "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_server_names" PRIMARY KEY ("host"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "server_names"`);
  }
}
