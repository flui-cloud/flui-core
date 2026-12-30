jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));

import { IAM_ROLE } from '../../iam/constants/iam-roles';
import { CloneFenceService } from '../data/clone-fence.service';
import {
  ADMIN,
  BOB,
  PROJECT_A,
  StackWorld,
  codeOf,
  grant,
  stackWorld,
} from '../testing/stack-world';

const stackOf = async (world: StackWorld) => {
  world.app('web');
  return world.membership.create({
    project: world.project(PROJECT_A),
    clusterId: 'c1',
    name: 'Shop',
    origin: 'manual' as never,
    createdBy: null,
    components: [{ applicationId: 'web' }],
  });
};

const instanceOf = (
  world: StackWorld,
  stackId: string,
  more: Record<string, unknown> = {},
) => {
  const row = {
    id: 'i1',
    code: 'k3x9q2',
    stackId,
    projectId: PROJECT_A,
    clusterId: 'c1',
    state: 'ready',
    createdAt: new Date(),
    ...more,
  };
  world.instances.rows.push(row as never);
  return row;
};

describe('dissolving a stack that has temporary instances', () => {
  it('is refused with their names, and changes nothing', async () => {
    const world = stackWorld();
    const stack = await stackOf(world);
    instanceOf(world, stack.id);
    const before = world.snapshot();

    await expect(
      world.service.dissolve(ADMIN, PROJECT_A, stack.id),
    ).rejects.toMatchObject({
      response: {
        code: 'HAS_TEMPORARY_INSTANCES',
        message: expect.stringContaining('k3x9q2'),
        instances: [{ id: 'i1', state: 'ready' }],
      },
    });
    expect(world.snapshot()).toBe(before);
  });

  it('asks the ones named to go, together with the stack', async () => {
    const world = stackWorld();
    const stack = await stackOf(world);
    const row = instanceOf(world, stack.id);

    await world.service.dissolve(ADMIN, PROJECT_A, stack.id, ['i1']);

    expect(row.state).toBe('removing');
    expect(world.stacks.rows[0].deletedAt).toBeInstanceOf(Date);
    expect(world.apps.rows[0].deletedAt).toBeNull();
  });

  it('asks none to go when another one was not named', async () => {
    const world = stackWorld();
    const stack = await stackOf(world);
    const named = instanceOf(world, stack.id);
    instanceOf(world, stack.id, { id: 'i2', code: 'zz9zz9' });

    expect(
      await codeOf(world.service.dissolve(ADMIN, PROJECT_A, stack.id, ['i1'])),
    ).toBe('HAS_TEMPORARY_INSTANCES');
    expect(named.state).toBe('ready');
  });

  it('is not a way to remove an instance for somebody who may not', async () => {
    const world = stackWorld([
      grant({ projectIds: [PROJECT_A] }, IAM_ROLE.OPERATOR),
    ]);
    const stack = await stackOf(world);
    const row = instanceOf(world, stack.id);
    const may = jest
      .spyOn(world.access, 'assertCanOnInstance')
      .mockRejectedValue(new Error('not allowed'));

    await expect(
      world.service.dissolve(BOB, PROJECT_A, stack.id, ['i1']),
    ).rejects.toThrow();
    expect(may).toHaveBeenCalledWith(
      BOB,
      'delete',
      expect.objectContaining({ id: 'i1' }),
    );
    expect(row.state).toBe('ready');
  });

  it('goes as before once they are removed', async () => {
    const world = stackWorld();
    const stack = await stackOf(world);
    instanceOf(world, stack.id, { state: 'removed' });

    await world.service.dissolve(ADMIN, PROJECT_A, stack.id);

    expect(world.stacks.rows[0].deletedAt).toBeInstanceOf(Date);
  });

  it('does not lose its name to a later deploy while one stands', async () => {
    const world = stackWorld();
    const stack = await stackOf(world);
    Object.assign(world.stacks.rows[0], { origin: 'manifest' });
    Object.assign(world.apps.rows[0], { deletedAt: new Date() });
    instanceOf(world, stack.id);
    world.app('api');
    world.app('ui');

    await world.membership.registerCreatedTogether({
      clusterId: 'c1',
      name: 'Shop',
      otherwise: 'Shop 2',
      createdBy: null,
      applicationIds: ['api', 'ui'],
    });

    expect(world.stacks.rows.map((s) => [s.name, !!s.deletedAt])).toEqual([
      ['Shop', false],
      ['Shop 2', false],
    ]);
  });
});

describe('dissolving a permanent copy that stopped with data of the original', () => {
  const stopped = async (state: string) => {
    const world = stackWorld();
    const stack = await stackOf(world);
    const cloning = {
      state: 'failed',
      from: { stackId: 'stack-original', name: 'shop' },
      realData: { generation: 1 },
      namespace: 'p-shop',
      data: { real: { state }, runs: [{ kind: 'copy' }] },
    };
    Object.assign(world.stacks.rows[0], { cloning });
    const dissolve = () => world.service.dissolve(ADMIN, PROJECT_A, stack.id);
    return { world, stack, dissolve };
  };

  it('opens its applications to the project again', async () => {
    const { world, stack, dissolve } = await stopped('cleared');
    await dissolve();
    expect(world.fence.opened).toEqual([
      { id: stack.id, clusterId: stack.clusterId, namespace: 'p-shop' },
    ]);
    expect(world.stacks.rows[0].deletedAt).toBeInstanceOf(Date);
  });

  it('leaves it to be tried again when they cannot be opened', async () => {
    const { world, dissolve } = await stopped('cleared');
    world.fence.fails = true;
    await expect(dissolve()).rejects.toMatchObject({
      response: {
        code: 'STACK_CLONING',
        message: expect.stringContaining('still closed to the rest'),
      },
    });
    const [row] = world.stacks.rows;
    expect([!!row.deletedAt, row.cloning.state]).toEqual([false, 'failed']);
    world.fence.fails = false;
    await dissolve();
    expect(world.fence.opened).toHaveLength(1);
  });

  it.each([
    ['deleted', false],
    ['lost', false],
    ['deleting', true],
    ['deletion_failed', true],
    ['stopped', true],
    ['ready', true],
  ])('on a cluster that is %s: stays closed is %s', async (status, stays) => {
    const { world, dissolve } = await stopped('cleared');
    const removed: string[] = [];
    const fence = new CloneFenceService(
      { findOne: async () => ({ status, kubeconfigEncrypted: 'k' }) } as never,
      {
        deleteResource: async (_k: string, _kind: string, name: string) => {
          removed.push(name);
          throw new Error('connect ETIMEDOUT');
        },
      } as never,
      {} as never,
      { decrypt: (sealed: string) => sealed } as never,
    );
    Object.assign(world.service, { fence });
    if (stays) await expect(dissolve()).rejects.toThrow('still closed');
    else await dissolve();
    const [row] = world.stacks.rows;
    expect([!!row.deletedAt, removed.length]).toEqual([!stays, stays ? 1 : 0]);
  });

  it('does not open what may still hold data nobody prepared', async () => {
    const { world, dissolve } = await stopped('clearing');
    await expect(dissolve()).rejects.toThrow('was never prepared and checked');
    expect(world.fence.opened).toEqual([]);
  });

  it('keeps the record of an original it may still have stopped', async () => {
    const { world, dissolve } = await stopped('copying');
    const [row] = world.stacks.rows;
    const stop = { state: 'stopped', until: new Date().toISOString() };
    Object.assign(row.cloning.data.real, { stop });
    await expect(dissolve()).rejects.toThrow('was never prepared and checked');
    expect([!!row.deletedAt, row.cloning.data.real.stop]).toEqual([
      false,
      stop,
    ]);
  });
});
