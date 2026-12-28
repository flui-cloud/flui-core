import { getMetadataArgsStorage } from 'typeorm';
import { StackInstanceEntity } from '../modules/stacks/entities/stack-instance.entity';
import { migrations } from './index';
import { InstanceSettings1790000000096 } from './1790000000096-InstanceSettings';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new InstanceSettings1790000000096()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql.join('\n');
};

describe('InstanceSettings1790000000096', () => {
  it('adds a column the version before does without, written once', async () => {
    const { options } = getMetadataArgsStorage().columns.find(
      (c) => c.target === StackInstanceEntity && c.propertyName === 'settings',
    );
    expect(options).toMatchObject({
      type: 'jsonb',
      nullable: true,
      update: false,
    });
    expect(await run('up')).toBe(
      'ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "settings" jsonb',
    );
    expect(await run('down')).toBe(
      'ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "settings"',
    );
  });

  it('is registered after the table it adds to', () => {
    const names = migrations.map((m) => m.name);
    expect(names.indexOf('InstanceSettings1790000000096')).toBeGreaterThan(
      names.indexOf('StackInstances1790000000077'),
    );
  });
});
