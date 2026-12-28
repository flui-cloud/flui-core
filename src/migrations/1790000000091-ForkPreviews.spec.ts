import { getMetadataArgsStorage } from 'typeorm';
import { PreviewBuildEntity } from '../modules/preview-builds/entities/preview-build.entity';
import { PreviewWorkflowEntity } from '../modules/preview-builds/entities/preview-workflow.entity';
import { StackPullRequestEntity } from '../modules/stacks/entities/stack-pull-request.entity';
import { StackEntity } from '../modules/stacks/entities/stack.entity';
import { migrations } from './index';
import { ForkPreviews1790000000091 } from './1790000000091-ForkPreviews';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new ForkPreviews1790000000091()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('ForkPreviews1790000000091', () => {
  it.each([
    [StackEntity, 'forkPreviews', 'jsonb', 'jsonb'],
    [
      PreviewWorkflowEntity,
      'forks',
      'boolean',
      'boolean NOT NULL DEFAULT false',
    ],
    [PreviewBuildEntity, 'fork', 'boolean', 'boolean NOT NULL DEFAULT false'],
    [
      StackPullRequestEntity,
      'fork',
      'boolean',
      'boolean NOT NULL DEFAULT false',
    ],
  ] as const)(
    'adds to %p what the version before does without: %s',
    async (target, name, type, sql) => {
      const { options } = getMetadataArgsStorage().columns.find(
        (c) => c.target === target && c.propertyName === name,
      );
      expect(options.type).toBe(type);
      expect(options.nullable ?? options.default === false).toBe(true);
      expect((await run('up')).join('\n')).toContain(
        `ADD COLUMN IF NOT EXISTS "${name}" ${sql}`,
      );
      expect((await run('down')).join('\n')).toContain(
        `DROP COLUMN IF EXISTS "${name}"`,
      );
    },
  );

  it('makes the indexes the entity has', async () => {
    const up = (await run('up')).join('\n');
    const own = getMetadataArgsStorage().indices.filter(
      (i) => i.target === PreviewBuildEntity,
    );
    expect(own).toHaveLength(2);
    for (const { name, columns, where } of own) {
      expect(up).toContain(
        `"${name}" ON "preview_builds" (${(columns as string[]).map((c) => `"${c}"`).join(', ')}) WHERE ${where}`,
      );
    }
  });

  it('leaves no image of a fork to a version that would take it for one of the repository', async () => {
    const [first, , , back] = await run('down');
    expect(first).toBe('DELETE FROM "preview_builds" WHERE "fork"');
    expect(back).not.toContain('"fork"');
  });

  it('is registered after the tables it adds to', () => {
    const names = migrations.map((m) => m.name);
    expect(names.indexOf('ForkPreviews1790000000091')).toBeGreaterThan(
      names.indexOf('StackPreviews1790000000087'),
    );
  });
});
