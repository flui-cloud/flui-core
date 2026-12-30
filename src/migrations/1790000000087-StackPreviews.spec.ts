import { getMetadataArgsStorage } from 'typeorm';
import { StackPullRequestEntity } from '../modules/stacks/entities/stack-pull-request.entity';
import { StackEntity } from '../modules/stacks/entities/stack.entity';
import { migrations } from './index';
import { StackPreviews1790000000087 } from './1790000000087-StackPreviews';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new StackPreviews1790000000087()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};
const columnsOf = (target: unknown) =>
  getMetadataArgsStorage().columns.filter((c) => c.target === target);

describe('StackPreviews1790000000087', () => {
  it('adds an optional column and a table of its own, and takes them away again', async () => {
    const [column, table, index, ...more] = await run('up');
    expect(more).toEqual([]);
    expect(column).toBe(
      'ALTER TABLE "stacks" ADD COLUMN IF NOT EXISTS "previews" jsonb',
    );
    expect(
      columnsOf(StackEntity).find((c) => c.propertyName === 'previews').options,
    ).toMatchObject({ type: 'jsonb', nullable: true });
    // Those that came later have a migration of their own.
    const later = [
      'askedAt',
      'publicNote',
      'comment',
      'fork',
      'closedAt',
      'vouchedGeneration',
    ];
    for (const { propertyName } of columnsOf(StackPullRequestEntity)) {
      if (later.includes(propertyName)) continue;
      expect(table).toContain(`"${propertyName}" `);
    }
    expect(index).toContain('("stackId", "githubRepositoryId", "number")');
    expect(await run('down')).toEqual([
      'DROP TABLE IF EXISTS "stack_pull_requests"',
      'ALTER TABLE "stacks" DROP COLUMN IF EXISTS "previews"',
    ]);
  });

  it('is registered after the tables it is about', () => {
    const names = migrations.map((m) => m.name);
    expect(names.indexOf('StackPreviews1790000000087')).toBeGreaterThan(
      names.indexOf('PreviewBuilds1790000000082'),
    );
  });
});
