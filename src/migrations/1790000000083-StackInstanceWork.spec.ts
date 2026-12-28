import { getMetadataArgsStorage } from 'typeorm';
import { StackInstanceEntity } from '../modules/stacks/entities/stack-instance.entity';
import { migrations } from './index';
import { StackInstanceWork1790000000083 } from './1790000000083-StackInstanceWork';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new StackInstanceWork1790000000083()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('StackInstanceWork1790000000083', () => {
  it('adds optional columns and the operations of an instance', async () => {
    const up = await run('up');
    expect(up).toHaveLength(3);
    expect(up[0]).toBe(
      'ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "answersSealed" text, ADD COLUMN IF NOT EXISTS "dataCheckedAt" timestamptz',
    );
    expect(up[1]).toContain(`ADD VALUE IF NOT EXISTS 'create_stack_instance'`);
    expect(up[2]).toContain(`ADD VALUE IF NOT EXISTS 'update_stack_instance'`);
    expect(await run('down')).toHaveLength(1);
  });

  it('keeps the answers out of every ordinary read', () => {
    const column = getMetadataArgsStorage().columns.find(
      (c) =>
        c.target === StackInstanceEntity && c.propertyName === 'answersSealed',
    );
    expect(column.options).toMatchObject({ nullable: true, select: false });
  });

  it('is registered after the table it changes', () => {
    const names = migrations.map((m) => m.name);
    expect(names.indexOf('StackInstanceWork1790000000083')).toBeGreaterThan(
      names.indexOf('StackInstances1790000000077'),
    );
  });
});
