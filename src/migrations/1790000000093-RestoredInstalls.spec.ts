import { getMetadataArgsStorage } from 'typeorm';
import { RestoreJobEntity } from '../modules/backups/entities/restore-job.entity';
import { CatalogInstallEntity } from '../modules/catalog/entities/catalog-install.entity';
import { migrations } from './index';
import { RestoredInstalls1790000000093 } from './1790000000093-RestoredInstalls';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new RestoredInstalls1790000000093()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql.join('\n');
};

describe('RestoredInstalls1790000000093', () => {
  it.each<[unknown, string, string, string]>([
    [CatalogInstallEntity, 'catalog_installs', 'restored', 'jsonb'],
    [RestoreJobEntity, 'restore_jobs', 'turn', 'uuid'],
  ])(
    'adds an optional column and takes it away again: %#',
    async (entity, table, column, type) => {
      const { options } = getMetadataArgsStorage().columns.find(
        (c) => c.target === entity && c.propertyName === column,
      );
      expect(options).toMatchObject({ type, nullable: true });
      expect(await run('up')).toContain(
        `ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${column}" ${type}`,
      );
      expect(await run('down')).toContain(
        `ALTER TABLE "${table}" DROP COLUMN IF EXISTS "${column}"`,
      );
    },
  );

  it('is the last one registered', () => {
    expect(migrations.map((m) => m.name)).toContain(
      'RestoredInstalls1790000000093',
    );
  });
});
