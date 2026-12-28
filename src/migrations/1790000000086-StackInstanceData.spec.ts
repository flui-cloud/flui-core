import { getMetadataArgsStorage } from 'typeorm';
import { StackInstanceEntity } from '../modules/stacks/entities/stack-instance.entity';
import { migrations } from './index';
import { StackInstanceData1790000000086 } from './1790000000086-StackInstanceData';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new StackInstanceData1790000000086()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('StackInstanceData1790000000086', () => {
  it('adds optional columns, and takes away nothing else', async () => {
    expect(await run('up')).toEqual([
      'ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "data" jsonb, ADD COLUMN IF NOT EXISTS "dataWanted" jsonb',
    ]);
    expect(await run('down')).toEqual([
      'ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "dataWanted", DROP COLUMN IF EXISTS "data"',
    ]);
  });

  it('keeps the output of the steps out of every ordinary read', () => {
    const column = getMetadataArgsStorage().columns.find(
      (c) => c.target === StackInstanceEntity && c.propertyName === 'data',
    );
    expect(column.options).toMatchObject({ nullable: true, select: false });
  });

  it('is registered after the table it changes', () => {
    const names = migrations.map((m) => m.name);
    expect(names.indexOf('StackInstanceData1790000000086')).toBeGreaterThan(
      names.indexOf('StackInstances1790000000077'),
    );
  });
});
