import { getMetadataArgsStorage } from 'typeorm';
import { StackPullRequestEntity } from '../modules/stacks/entities/stack-pull-request.entity';
import { migrations } from './index';
import { PreviewClosedAt1790000000095 } from './1790000000095-PreviewClosedAt';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new PreviewClosedAt1790000000095()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql.join('\n');
};

describe('PreviewClosedAt1790000000095', () => {
  it('adds what the version before does without', async () => {
    const { options } = getMetadataArgsStorage().columns.find(
      (c) =>
        c.target === StackPullRequestEntity && c.propertyName === 'closedAt',
    );
    expect(options).toMatchObject({ type: 'timestamptz', nullable: true });
    expect(await run('up')).toContain(
      'ALTER TABLE "stack_pull_requests" ADD COLUMN IF NOT EXISTS "closedAt" TIMESTAMP WITH TIME ZONE',
    );
    expect(await run('down')).toContain(
      'ALTER TABLE "stack_pull_requests" DROP COLUMN IF EXISTS "closedAt"',
    );
  });

  it('is registered after the table it adds to', () => {
    const names = migrations.map((m) => m.name);
    expect(names.indexOf('PreviewClosedAt1790000000095')).toBeGreaterThan(
      names.indexOf('StackPreviews1790000000087'),
    );
  });
});
