jest.mock('@kubernetes/client-node', () => ({}));

import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { StackEntity, StackOrigin } from '../entities/stack.entity';
import {
  PROJECT_A,
  PROJECT_B,
  StackWorld,
  codeOf,
  stackWorld,
} from '../testing/stack-world';

const create = (
  world: StackWorld,
  ids: Array<string | [string, string]>,
  name = 'Shop',
) =>
  world.membership.create({
    project: world.project(PROJECT_A),
    clusterId: 'c1',
    name,
    origin: StackOrigin.GROUPED,
    createdBy: null,
    components: ids.map((id) =>
      typeof id === 'string'
        ? { applicationId: id }
        : { applicationId: id[0], name: id[1] },
    ),
  });

const set = (world: StackWorld, stackId: string, ids: string[]) =>
  world.membership.setComponents({
    stackId,
    project: world.project(PROJECT_A),
    components: ids.map((applicationId) => ({ applicationId })),
  });

describe('putting applications in a stack', () => {
  it('writes an install and all its applications together, and nothing else about them', async () => {
    const world = stackWorld();
    world.app('web');
    const install = world.install('wiki', ['app', 'db']);
    const before = world.apps.rows.map((a) => a.updatedAt.getTime());

    const stack = await create(world, ['web', 'wiki-db']);

    expect(world.members(stack.id)).toEqual([
      ['web', 'web'],
      ['wiki-app', 'wiki-app'],
      ['wiki-db', 'wiki-db'],
    ]);
    expect(install).toMatchObject({ stackId: stack.id, componentName: 'wiki' });
    expect(world.apps.rows.map((a) => a.updatedAt.getTime())).toEqual(before);
    expect(world.locked).toEqual([
      ProjectEntity,
      CatalogInstallEntity,
      ApplicationEntity,
    ]);
  });

  it('leaves nothing half written when a write fails', async () => {
    const world = stackWorld();
    world.install('wiki', ['app', 'db']);
    const before = world.snapshot();
    world.failing.on = ApplicationEntity;
    await expect(create(world, ['wiki-app'])).rejects.toThrow('went away');
    expect(world.snapshot()).toBe(before);
  });

  it('refuses a component name used twice', async () => {
    const world = stackWorld();
    world.app('web');
    world.app('api');
    expect(
      await codeOf(
        create(world, [
          ['web', 'front'],
          ['api', 'front'],
        ]),
      ),
    ).toBe('STACK_COMPONENT_NAME_TAKEN');
    expect(world.stacks.rows).toEqual([]);
  });

  it('refuses a second stack of the same name in the project', async () => {
    const world = stackWorld();
    world.app('web');
    world.app('api');
    await create(world, ['web']);
    expect(await codeOf(create(world, ['api'], 'shop'))).toBe(
      'STACK_NAME_TAKEN',
    );
  });

  it('refuses an application that is already in another stack', async () => {
    const world = stackWorld();
    world.app('web');
    world.app('api');
    const first = await create(world, ['web']);
    expect(await codeOf(create(world, ['api', 'web'], 'Other'))).toBe(
      'STACK_COMPONENT_IN_ANOTHER_STACK',
    );
    expect(world.members(first.id)).toEqual([['web', 'web']]);
  });

  it.each([
    ['of another project', { projectId: PROJECT_B }, 404],
    ['with no project, elsewhere', { projectId: null }, 404],
    ['that was deleted', { deletedAt: new Date() }, 404],
    ['of a temporary instance', { stackInstanceId: 'i1' }, 404],
    ['on another cluster', { clusterId: 'c2' }, 'STACK_COMPONENT_ELSEWHERE'],
    ['being deleted', { status: 'deleting' }, 'STACK_COMPONENT_NOT_READY'],
    ['of Flui itself', { category: 'system' }, 'STACK_COMPONENT_NOT_READY'],
  ])('refuses an application %s', async (_what, more, code) => {
    const world = stackWorld();
    world.app('web');
    world.app('odd', more as never);
    expect(await codeOf(create(world, ['web', 'odd']))).toBe(code);
    expect(world.stacks.rows).toEqual([]);
  });

  it('takes an application from before projects that runs in this project, leaving its project unset', async () => {
    const world = stackWorld();
    const old = world.app('old', { projectId: null, k8sNamespace: 'p-shop' });
    const stack = await create(world, ['old']);
    expect(old).toMatchObject({ stackId: stack.id, projectId: null });
  });

  it('takes an application of a removed install on its own, and leaves the install out', async () => {
    const world = stackWorld();
    const install = world.install('wiki', ['app', 'db'], {
      deletedAt: new Date(),
    });
    const stack = await create(world, ['wiki-app']);
    expect(world.members(stack.id)).toEqual([['wiki-app', 'wiki-app']]);
    expect(install.stackId).toBeNull();
  });
});

describe('changing a stack', () => {
  it('releases what is left out, whole install included, and keeps the names of the rest', async () => {
    const world = stackWorld();
    world.app('web');
    const install = world.install('wiki', ['app', 'db']);
    const stack = await create(world, [['web', 'front'], 'wiki-app']);

    await set(world, stack.id, ['web']);

    expect(world.members(stack.id)).toEqual([['web', 'front']]);
    expect(install).toMatchObject({ stackId: null, componentName: null });
    expect(world.apps.rows.map((a) => a.deletedAt)).toEqual([null, null, null]);
  });

  it('can swap two names', async () => {
    const world = stackWorld();
    world.app('web');
    world.app('api');
    const stack = await create(world, ['web', 'api']);
    await world.membership.setComponents({
      stackId: stack.id,
      project: world.project(PROJECT_A),
      components: [
        { applicationId: 'web', name: 'api' },
        { applicationId: 'api', name: 'web' },
      ],
    });
    expect(world.members(stack.id)).toEqual([
      ['api', 'web'],
      ['web', 'api'],
    ]);
  });

  it('refuses a component that is also a shared dependency', async () => {
    const world = stackWorld();
    world.app('web');
    world.app('mail');
    const stack = await create(world, ['web']);
    const both = world.membership.setComponents({
      stackId: stack.id,
      project: world.project(PROJECT_A),
      components: [{ applicationId: 'web' }, { applicationId: 'mail' }],
      sharedDependencies: [
        { name: 'smtp', applicationId: 'mail', onCopy: 'share' as never },
      ],
    });
    expect(await codeOf(both)).toBe('STACK_DEPENDENCY_IS_COMPONENT');
    expect(world.stacks.rows[0].sharedDependencies).toEqual([]);
  });

  it('dissolves the group and deletes no application or install', async () => {
    const world = stackWorld();
    world.app('web');
    const install = world.install('wiki', ['app', 'db']);
    const stack = await create(world, ['web', 'wiki-app']);
    await world.membership.dissolve(stack.id, PROJECT_A);

    expect(world.members(stack.id)).toEqual([]);
    expect(world.apps.rows).toHaveLength(3);
    expect(
      [...world.apps.rows, install].map((row) => [row.deletedAt, row.stackId]),
    ).toEqual(Array(4).fill([null, null]));
    expect(await codeOf(set(world, stack.id, ['web']))).toBe(404);
    await expect(create(world, ['web'])).resolves.toMatchObject({
      slug: 'shop',
    });
  });

  it('keeps what is in the stack while the original is stopped for a copy, and lets more join', async () => {
    const world = stackWorld();
    for (const id of ['web', 'api', 'worker']) world.app(id);
    const stack = await create(world, ['web', 'api']);
    const until = new Date(Date.now() + 60_000).toISOString();
    const stop = { state: 'stopped', until, apps: ['web', 'api'] };
    const copy = world.copyOf(stack.id, { runs: [], real: { stop } });
    const before = world.members(stack.id);

    const dissolved = world.membership.dissolve(stack.id, PROJECT_A);
    expect(await codeOf(dissolved)).toBe('STACK_INSTANCE_BUSY');
    expect(await codeOf(set(world, stack.id, ['web']))).toBe(
      'STACK_INSTANCE_BUSY',
    );
    expect(world.members(stack.id)).toEqual(before);
    await set(world, stack.id, ['web', 'api', 'worker']);

    Object.assign(copy.cloning.data.real.stop, { endedAt: until });
    await world.membership.dissolve(stack.id, PROJECT_A);
    expect(world.members(stack.id)).toEqual([]);
  });

  // Two writes of one project that lock applications in a different order wait
  // for each other forever; only a real database shows it, this keeps the order.
  it('takes the project before any other row, in every write', async () => {
    const world = stackWorld();
    world.app('web');
    world.app('api');
    const stack = await create(world, ['web']);
    const writes = [
      () => set(world, stack.id, ['api']),
      () => world.membership.rename(stack.id, PROJECT_A, 'Store'),
      () => world.membership.dissolve(stack.id, PROJECT_A),
      () =>
        world.membership.registerCreatedTogether({
          clusterId: 'c1',
          name: 'shop',
          otherwise: 'other',
          createdBy: null,
          applicationIds: ['web', 'api'],
        }),
    ];
    expect(world.locked[0]).toBe(ProjectEntity);
    for (const write of writes) {
      world.locked.length = 0;
      await write();
      expect(world.locked[0]).toBe(ProjectEntity);
      expect(world.locked.filter((e) => e === ProjectEntity)).toHaveLength(1);
    }
  });

  it('is not found through another project', async () => {
    const world = stackWorld();
    world.app('web');
    const stack = await create(world, ['web']);
    expect(await codeOf(world.membership.dissolve(stack.id, PROJECT_B))).toBe(
      404,
    );
    expect(
      await codeOf(world.membership.rename(stack.id, PROJECT_B, 'Mine')),
    ).toBe(404);
  });
});

describe('applications created together', () => {
  const register = (world: StackWorld, applicationIds: string[]) =>
    world.membership.registerCreatedTogether({
      clusterId: 'c1',
      name: 'shop',
      otherwise: 'shop 3f9a2c1',
      createdBy: null,
      applicationIds,
    });

  const twoWithDatabase = () => {
    const world = stackWorld();
    world.app('web');
    world.app('api');
    world.app('pg');
    world.services.rows.push({
      applicationId: 'api',
      name: 'database',
      bbApplicationId: 'pg',
      deletedAt: null,
    } as ApplicationServiceEntity);
    return world;
  };

  it('become one stack with the services they asked for, once however often it is recorded', async () => {
    const world = twoWithDatabase();
    const first = await register(world, ['web', 'api']);
    const after = world.snapshot();

    expect(world.members(first!)).toEqual([
      ['api', 'api'],
      ['pg', 'api-database'],
      ['web', 'web'],
    ]);
    expect(await register(world, ['web', 'api'])).toBe(first);
    expect(world.snapshot()).toBe(after);
    expect(world.stacks.rows.map((s) => s.origin)).toEqual(['manifest']);
  });

  it('adds one more to the stack the others are already in', async () => {
    const world = twoWithDatabase();
    const first = await register(world, ['web', 'api']);
    world.app('worker');
    expect(await register(world, ['web', 'api', 'worker'])).toBe(first);
    expect(world.members(first!)).toHaveLength(4);
  });

  it('keeps what a person added to the stack in the meantime', async () => {
    const world = twoWithDatabase();
    const first = await register(world, ['web', 'api']);
    world.app('worker');
    const extra = world.app('extra');
    world.waiting.meanwhile = () =>
      Object.assign(extra, { stackId: first, componentName: 'extra' });
    await register(world, ['web', 'api', 'worker']);
    expect(world.members(first!).map(([id]) => id)).toEqual([
      'api',
      'extra',
      'pg',
      'web',
      'worker',
    ]);
  });

  it('are not held back by a component that was moved to another cluster', async () => {
    const world = twoWithDatabase();
    const first = await register(world, ['web', 'api']);
    world.apps.rows.find((a) => a.id === 'web')!.clusterId = 'c2';
    world.app('worker');
    expect(await register(world, ['api', 'worker'])).toBe(first);
    expect(world.members(first!).map(([id]) => id)).toEqual([
      'api',
      'pg',
      'worker',
    ]);
  });

  describe('when a stack of that name is empty', () => {
    const emptied = async (origin: StackOrigin, more: object = {}) => {
      const world = twoWithDatabase();
      const old = world.app('old');
      const stack = await create(world, ['old']);
      world.stacks.rows[0].origin = origin;
      Object.assign(old, { deletedAt: new Date(), ...more });
      await register(world, ['web', 'api']);
      const [was, now] = world.stacks.rows as StackEntity[];
      return { gone: !!was.deletedAt, name: now.name, old, stack };
    };

    it('take its name, if an earlier apply made it', async () => {
      const { gone, name, old } = await emptied(StackOrigin.MANIFEST);
      expect([gone, name, old.stackId]).toEqual([true, 'shop', null]);
    });

    it.each([
      ['a person made it', StackOrigin.GROUPED, {}],
      [
        'its application lives on, elsewhere',
        StackOrigin.MANIFEST,
        { deletedAt: null, clusterId: 'c2' },
      ],
    ])('leave it alone when %s', async (_why, origin, more) => {
      const { gone, name } = await emptied(origin, more);
      expect([gone, name]).toEqual([false, 'shop 3f9a2c1']);
    });
  });

  it('take another name when the project already has a stack called that', async () => {
    const world = twoWithDatabase();
    world.app('old');
    await create(world, ['old'], 'Shop');
    await register(world, ['web', 'api']);
    expect(world.stacks.rows.map((s) => s.name)).toEqual([
      'Shop',
      'shop 3f9a2c1',
    ]);
  });

  it('are left alone when a person has since put them in different stacks', async () => {
    const world = twoWithDatabase();
    await create(world, ['web'], 'One');
    await create(world, ['api'], 'Two');
    const before = world.snapshot();
    expect(await register(world, ['web', 'api'])).toBeNull();
    expect(world.snapshot()).toBe(before);
  });

  it('are no stack when there is only one, or no project', async () => {
    const world = stackWorld();
    world.app('web');
    world.app('x', { projectId: null });
    world.app('y', { projectId: null });
    expect(await register(world, ['web'])).toBeNull();
    expect(await register(world, ['x', 'y'])).toBeNull();
    expect(world.stacks.rows).toEqual([]);
  });
});
