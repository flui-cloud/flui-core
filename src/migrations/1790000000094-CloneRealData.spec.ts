import { getMetadataArgsStorage } from 'typeorm';
import { ApplicationEntity } from '../modules/applications/entities/application.entity';
import { StackEntity } from '../modules/stacks/entities/stack.entity';
import { migrations } from './index';
import { CloneRealData1790000000094 } from './1790000000094-CloneRealData';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new CloneRealData1790000000094()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql.join('\n');
};

describe('CloneRealData1790000000094', () => {
  it.each([
    [StackEntity, 'stacks', 'copiedData', 'jsonb', 'jsonb'],
    [
      ApplicationEntity,
      'applications',
      'linesFrom',
      'timestamptz',
      'TIMESTAMP WITH TIME ZONE',
    ],
  ] as const)(
    'adds to %p what the version before does without: %s.%s',
    async (target, table, name, type, sql) => {
      const { options } = getMetadataArgsStorage().columns.find(
        (c) => c.target === target && c.propertyName === name,
      );
      expect(options).toMatchObject({ type, nullable: true });
      expect(await run('up')).toContain(
        `ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${name}" ${sql}`,
      );
      expect(await run('down')).toContain(
        `ALTER TABLE "${table}" DROP COLUMN IF EXISTS "${name}"`,
      );
    },
  );

  it('is registered after the tables it adds to', () => {
    const names = migrations.map((m) => m.name);
    expect(names.indexOf('CloneRealData1790000000094')).toBeGreaterThan(
      names.indexOf('StackInstanceRealData1790000000090'),
    );
  });
});
