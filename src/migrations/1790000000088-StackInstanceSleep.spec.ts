import { getMetadataArgsStorage } from 'typeorm';
import { StackInstanceEntity } from '../modules/stacks/entities/stack-instance.entity';
import { migrations } from './index';
import { StackInstanceSleep1790000000088 } from './1790000000088-StackInstanceSleep';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new StackInstanceSleep1790000000088()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('StackInstanceSleep1790000000088', () => {
  it('adds optional columns, and leaves no row in a state an older version does not know', async () => {
    expect(await run('up')).toEqual([
      'ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "asleep" jsonb, ADD COLUMN IF NOT EXISTS "activeAt" timestamptz DEFAULT now()',
    ]);
    expect(await run('down')).toEqual([
      `UPDATE "stack_instances" SET "state" = 'ready' WHERE "state" = 'asleep'`,
      'ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "activeAt", DROP COLUMN IF EXISTS "asleep"',
    ]);
  });

  it.each(['asleep', 'activeAt'])('keeps %s optional', (name) => {
    const column = getMetadataArgsStorage().columns.find(
      (c) => c.target === StackInstanceEntity && c.propertyName === name,
    );
    expect(column.options).toMatchObject({ nullable: true });
  });

  it('is registered after the table it changes', () => {
    const names = migrations.map((m) => m.name);
    expect(names.indexOf('StackInstanceSleep1790000000088')).toBeGreaterThan(
      names.indexOf('StackInstances1790000000077'),
    );
  });
});
