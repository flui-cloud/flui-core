import { getMetadataArgsStorage } from 'typeorm';
import { AppEndpointEntity } from '../modules/dns/entities/app-endpoint.entity';
import { StackInstanceEntity } from '../modules/stacks/entities/stack-instance.entity';
import { migrations } from './index';
import { StackInstanceAddresses1790000000085 } from './1790000000085-StackInstanceAddresses';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new StackInstanceAddresses1790000000085()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('StackInstanceAddresses1790000000085', () => {
  it('adds two optional columns and takes them away again', async () => {
    expect(await run('up')).toEqual([
      'ALTER TABLE "stack_instances" ADD COLUMN IF NOT EXISTS "addresses" jsonb',
      'ALTER TABLE "app_endpoints" ADD COLUMN IF NOT EXISTS "closedAt" TIMESTAMP WITH TIME ZONE',
    ]);
    expect(await run('down')).toEqual([
      'ALTER TABLE "app_endpoints" DROP COLUMN IF EXISTS "closedAt"',
      'ALTER TABLE "stack_instances" DROP COLUMN IF EXISTS "addresses"',
    ]);
    const column = (target: unknown, name: string) =>
      getMetadataArgsStorage().columns.find(
        (c) => c.target === target && c.propertyName === name,
      ).options;
    expect(column(StackInstanceEntity, 'addresses')).toMatchObject({
      type: 'jsonb',
      nullable: true,
    });
    expect(column(AppEndpointEntity, 'closedAt')).toMatchObject({
      type: 'timestamptz',
      nullable: true,
    });
  });

  it('is registered after the table it changes', () => {
    const names = migrations.map((m) => m.name);
    expect(
      names.indexOf('StackInstanceAddresses1790000000085'),
    ).toBeGreaterThan(names.indexOf('StackInstances1790000000077'));
  });
});
