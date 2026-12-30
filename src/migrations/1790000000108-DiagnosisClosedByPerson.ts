import { MigrationInterface, QueryRunner } from 'typeorm';

/** Tells what a person closed from what ended by itself. */
export class DiagnosisClosedByPerson1790000000108
  implements MigrationInterface
{
  name = 'DiagnosisClosedByPerson1790000000108';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "crash_diagnoses"
        ADD COLUMN IF NOT EXISTS "closedByPerson" boolean NOT NULL DEFAULT false
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "crash_diagnoses" DROP COLUMN IF EXISTS "closedByPerson"`,
    );
  }
}
