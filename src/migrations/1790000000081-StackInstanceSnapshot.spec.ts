import { getMetadataArgsStorage } from 'typeorm';
import { StackInstanceEntity } from '../modules/stacks/entities/stack-instance.entity';
import { migrations } from './index';
import { StackInstanceSnapshot1790000000081 } from './1790000000081-StackInstanceSnapshot';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new StackInstanceSnapshot1790000000081()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('StackInstanceSnapshot1790000000081', () => {
  it('adds one optional column and takes it back', async () => {
    expect(await run('up')).toEqual([
      'ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "snapshotSealed" text',
    ]);
    expect(await run('down')).toEqual([
      'ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "snapshotSealed"',
    ]);
  });

  it('is a column nobody reads by accident', () => {
    const column = getMetadataArgsStorage().columns.find(
      (c) =>
        c.target === StackInstanceEntity && c.propertyName === 'snapshotSealed',
    );
    expect(column.options).toMatchObject({
      type: 'text',
      nullable: true,
      select: false,
    });
  });

  it('is registered after the table it changes', () => {
    const at = migrations.indexOf(StackInstanceSnapshot1790000000081);
    const instances = migrations.findIndex(
      (m) => m.name === 'StackInstances1790000000077',
    );
    expect(at).toBeGreaterThan(instances);
  });
});
