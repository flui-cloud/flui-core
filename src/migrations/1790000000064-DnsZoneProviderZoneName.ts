import { MigrationInterface, QueryRunner } from 'typeorm';

export class DnsZoneProviderZoneName1790000000064
  implements MigrationInterface
{
  name = 'DnsZoneProviderZoneName1790000000064';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "dns_zones" ADD COLUMN IF NOT EXISTS "providerZoneName" character varying`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "dns_zones" DROP COLUMN IF EXISTS "providerZoneName"`,
    );
  }
}
