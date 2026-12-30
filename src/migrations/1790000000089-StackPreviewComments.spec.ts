import { getMetadataArgsStorage } from 'typeorm';
import { StackPullRequestEntity } from '../modules/stacks/entities/stack-pull-request.entity';
import { StackEntity } from '../modules/stacks/entities/stack.entity';
import { migrations } from './index';
import { StackPreviewComments1790000000089 } from './1790000000089-StackPreviewComments';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new StackPreviewComments1790000000089()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql.join('\n');
};
const COLUMNS = [
  [StackEntity, 'previewsTrouble', 'jsonb', 'jsonb'],
  [
    StackPullRequestEntity,
    'askedAt',
    'timestamptz',
    'TIMESTAMP WITH TIME ZONE',
  ],
  [StackPullRequestEntity, 'publicNote', 'text', 'text'],
  [StackPullRequestEntity, 'comment', 'jsonb', 'jsonb'],
] as const;

describe('StackPreviewComments1790000000089', () => {
  it.each(COLUMNS)(
    'adds an optional column to %p, %s, and takes it away again',
    async (target, name, type, sql) => {
      const { options } = getMetadataArgsStorage().columns.find(
        (c) => c.target === target && c.propertyName === name,
      );
      expect(options).toMatchObject({ type, nullable: true });
      expect(await run('up')).toContain(
        `ADD COLUMN IF NOT EXISTS "${name}" ${sql}`,
      );
      expect(await run('down')).toContain(`DROP COLUMN IF EXISTS "${name}"`);
    },
  );

  it('is registered after the table it adds to', () => {
    const names = migrations.map((m) => m.name);
    expect(names.indexOf('StackPreviewComments1790000000089')).toBeGreaterThan(
      names.indexOf('StackPreviews1790000000087'),
    );
  });
});
