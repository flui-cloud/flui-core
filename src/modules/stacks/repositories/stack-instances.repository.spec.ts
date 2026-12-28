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
