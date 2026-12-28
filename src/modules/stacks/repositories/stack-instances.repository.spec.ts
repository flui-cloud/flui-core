import { DataSource, EntitySchema } from 'typeorm';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { StackInstancesRepository } from './stack-instances.repository';

describe('what stays written of an instance that is gone', () => {
  const written = async (to: StackInstanceState) => {
    let values: Record<string, unknown> = {};
    const query = {
      update: () => query,
      set: (set: Record<string, unknown>) => {
        values = set;
        return query;
      },
      where: () => query,
      andWhere: () => query,
      execute: async () => ({ affected: 1 }),
    };
    const repository = new StackInstancesRepository({
      createQueryBuilder: () => query,
    } as never);
    await repository.move({ id: 'i', token: 't', generation: 1 }, to);
    return values;
  };

  it('is neither what it was copied from nor the answers given for it', async () => {
    expect(await written(StackInstanceState.REMOVED)).toMatchObject({
      snapshotSealed: null,
      answersSealed: null,
    });
    const kept = await written(StackInstanceState.READY);
    expect(kept).not.toHaveProperty('snapshotSealed');
    expect(kept).not.toHaveProperty('answersSealed');
  });
});

describe('more time for an instance', () => {
  it('is given in the one write that sees whether somebody was told that it goes', async () => {
    const asked: object[] = [];
    const repository = new StackInstancesRepository({
      update: async (where: object) => {
        asked.push(where);
        return { affected: 0 };
      },
    } as never);
    expect(await repository.extend('i', new Date())).toBe(false);
    const Row = new EntitySchema<{ id: string }>({
      name: 'row',
      columns: {
        id: { type: 'text', primary: true },
        state: { type: 'text' },
        dataWanted: { type: 'jsonb' },
      } as never,
    });
    const source = new DataSource({ type: 'postgres', entities: [Row] });
    // Metadata only: `initialize` would connect.
    await (
      source as unknown as { buildMetadatas(): Promise<void> }
    ).buildMetadatas();
    const [sql, values] = source
      .createQueryBuilder()
      .update(Row)
      .set({ id: 'i' })
      .where(asked[0])
      .getQueryAndParameters();
    expect(sql).toMatch(
      /AND \("dataWanted" IS NULL OR NOT\("dataWanted" ::jsonb @> \$\d+\) OR "dataWanted" ::jsonb @> \$\d+\)/,
    );
    expect(values.slice(-2)).toEqual([
      '{"leaves":{}}',
      '{"leaves":{"auto":true}}',
    ]);
  });
});
