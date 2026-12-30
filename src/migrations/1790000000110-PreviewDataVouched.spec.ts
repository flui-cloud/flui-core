import { getMetadataArgsStorage } from 'typeorm';
import { StackPullRequestEntity } from '../modules/stacks/entities/stack-pull-request.entity';
import { migrations } from './index';
import { PreviewDataVouched1790000000110 } from './1790000000110-PreviewDataVouched';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new PreviewDataVouched1790000000110()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql.join('\n');
};

describe('PreviewDataVouched1790000000110', () => {
  it('adds what the version before does without', async () => {
    const { options } = getMetadataArgsStorage().columns.find(
      (c) =>
        c.target === StackPullRequestEntity &&
        c.propertyName === 'vouchedGeneration',
    );
    expect(options).toMatchObject({ type: 'integer', nullable: true });
    expect(await run('up')).toContain(
      'ALTER TABLE "stack_pull_requests" ADD COLUMN IF NOT EXISTS "vouchedGeneration" integer',
    );
    expect(await run('down')).toContain(
      'ALTER TABLE "stack_pull_requests" DROP COLUMN IF EXISTS "vouchedGeneration"',
    );
  });

  it('is registered after the table it adds to', () => {
    const names = migrations.map((m) => m.name);
    expect(names.indexOf('PreviewDataVouched1790000000110')).toBeGreaterThan(
      names.indexOf('StackPreviews1790000000087'),
    );
  });
});
