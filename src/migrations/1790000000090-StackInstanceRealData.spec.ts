import { getMetadataArgsStorage } from 'typeorm';
import { StackInstanceEntity } from '../modules/stacks/entities/stack-instance.entity';
import { migrations } from './index';
import { StackInstanceRealData1790000000090 } from './1790000000090-StackInstanceRealData';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new StackInstanceRealData1790000000090()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('StackInstanceRealData1790000000090', () => {
  it('adds an optional column, and takes away nothing else', async () => {
    expect(await run('up')).toEqual([
      'ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "realData" jsonb',
    ]);
    expect(await run('down')).toEqual([
      'ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "realData"',
    ]);
    const column = getMetadataArgsStorage().columns.find(
      (c) => c.target === StackInstanceEntity && c.propertyName === 'realData',
    );
    expect(column.options).toMatchObject({ type: 'jsonb', nullable: true });
  });

  it('is registered after the table it changes', () => {
    const names = migrations.map((m) => m.name);
    expect(names.indexOf('StackInstanceRealData1790000000090')).toBeGreaterThan(
      names.indexOf('StackInstances1790000000077'),
    );
  });
});
