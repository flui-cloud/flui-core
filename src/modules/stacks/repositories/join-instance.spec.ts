import { QueryFailedError } from 'typeorm';
import { codeOf } from '../testing/stack-world';
import { joinInstance } from './join-instance';

jest.mock('@kubernetes/client-node', () => ({}));

const ROW = { slug: 'api-k3x9q2', stackInstanceId: 'i1', componentName: 'api' };

/** What the database answers; the races are proved against a real one. */
function rows(instance: object | null, refusal?: { code: string }) {
  const update: Record<string, unknown> = { execute: async () => ({}) };
  for (const step of ['update', 'set', 'where', 'andWhere']) {
    update[step] = () => update;
  }
  const save = jest.fn(async (row: object) => {
    if (refusal) throw new QueryFailedError('', [], refusal as never);
    return row;
  });
  const manager = {
    findOne: async () => instance,
    getRepository: () => ({ createQueryBuilder: () => update, save }),
  };
  const repository = {
    manager: {
      transaction: (work: (m: unknown) => Promise<unknown>) => work(manager),
    },
  } as never;
  return { save, join: () => joinInstance(repository, { ...ROW }) };
}

describe('adding to a temporary instance', () => {
  it('writes while the instance is wanted', async () => {
    const { join } = rows({ state: 'preparing' });
    await expect(join()).resolves.toEqual(ROW);
  });

  it.each([
    ['gone', null, 404],
    ['on its way out', { state: 'removing' }, 'STACK_INSTANCE_LEAVING'],
  ])('writes nothing when it is %s', async (_what, instance, code) => {
    const { join, save } = rows(instance);
    expect(await codeOf(join())).toBe(code);
    expect(save).not.toHaveBeenCalled();
  });

  it('says the component is there already, and hides no other failure', async () => {
    const at = { state: 'ready' };
    expect(await codeOf(rows(at, { code: '23505' }).join())).toBe(
      'STACK_INSTANCE_COMPONENT_EXISTS',
    );
    await expect(rows(at, { code: '40001' }).join()).rejects.toBeInstanceOf(
      QueryFailedError,
    );
  });
});
