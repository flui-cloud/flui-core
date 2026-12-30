jest.mock('@kubernetes/client-node', () => ({}));

import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { StackOrigin } from '../entities/stack.entity';
import {
  ADMIN,
  PROJECT_A,
  PROJECT_B,
  StackWorld,
  codeOf,
  stackWorld,
} from '../testing/stack-world';

const empty = (world: StackWorld) =>
  world.membership.create({
    project: world.project(PROJECT_A),
    clusterId: 'c1',
    name: 'Shop',
    origin: StackOrigin.MANIFEST,
    createdBy: null,
    components: [],
  });

const saved = async (world: StackWorld, ...ids: string[]) =>
  world.service.create(ADMIN, PROJECT_A, {
    name: 'Shop',
    components: ids.map((applicationId) => ({ applicationId })),
  });

describe('a stack that is filled a piece at a time', () => {
  it('keeps what it has when something joins it', async () => {
    const world = stackWorld();
    world.app('web');
    world.app('mail', { projectId: PROJECT_B });
    const stack = await saved(world, 'web');
    world.app('api');
    await world.membership.join({
      stackId: stack.id,
      project: world.project(PROJECT_A),
      components: [{ applicationId: 'api', name: 'back' }],
      sharedDependencies: [
        { name: 'mail', applicationId: 'mail', onCopy: 'share' as never },
      ],
    });
    expect(world.members(stack.id)).toEqual([
      ['api', 'back'],
      ['web', 'web'],
    ]);
    expect(world.stacks.rows[0].sharedDependencies).toHaveLength(1);
  });

  /** An install with its place in the stack, whose applications are still to come. */
  const arriving = async () => {
    const world = stackWorld();
    const stack = await empty(world);
    const install = world.install('wiki', [], {
      projectId: PROJECT_A,
      stackId: stack.id,
      componentName: 'docs',
      status: CatalogInstallStatus.INSTALLING,
    });
    return { world, stack, install };
  };

  it('gives the applications of an install their place once there are any', async () => {
    const { world, stack, install } = await arriving();
    await world.membership.followInstall(install.id);
    expect(world.members(stack.id)).toEqual([]);
    world.app('wiki-db', {
      metadata: { catalogInstallId: 'wiki' },
      labels: { 'flui.cloud/composed-component': 'db' },
    });
    await world.membership.followInstall(install.id);
    await world.membership.followInstall(install.id);
    expect(world.members(stack.id)).toEqual([['wiki-db', 'docs-db']]);
  });

  it('does nothing for an install that is in no stack', async () => {
    const world = stackWorld();
    world.install('wiki', ['db'], { projectId: PROJECT_A });
    const before = world.snapshot();
    await world.membership.followInstall('wiki');
    expect(world.snapshot()).toBe(before);
  });

  it('does not lose an install on its way when the components are set, nor give its name away', async () => {
    const { world, stack, install } = await arriving();
    world.app('web');
    await world.service.setComponents(ADMIN, PROJECT_A, stack.id, {
      components: [{ applicationId: 'web' }],
    });
    expect(install).toMatchObject({ stackId: stack.id, componentName: 'docs' });
    expect(
      await codeOf(
        world.service.setComponents(ADMIN, PROJECT_A, stack.id, {
          components: [{ applicationId: 'web', name: 'docs' }],
        }),
      ),
    ).toBe('STACK_COMPONENT_NAME_TAKEN');
  });

  it('keeps its name from an apply while an install is on its way', async () => {
    const { world, stack } = await arriving();
    world.app('web');
    world.app('api');
    await world.membership.registerCreatedTogether({
      clusterId: 'c1',
      name: 'Shop',
      otherwise: 'Shop 2',
      createdBy: null,
      applicationIds: ['web', 'api'],
    });
    expect(world.stacks.rows.map((s) => [s.name, !!s.deletedAt])).toEqual([
      ['Shop', false],
      ['Shop 2', false],
    ]);
    expect(stack.deletedAt ?? null).toBeNull();
  });
});

describe('what changes while a write waits its turn', () => {
  it('answers that the project is not there when it was deleted meanwhile', async () => {
    const world = stackWorld();
    const project = world.project(PROJECT_A);
    world.waiting.meanwhile = () => world.projects.rows.splice(0, 1);
    expect(
      await codeOf(
        world.membership.create({
          project,
          clusterId: 'c1',
          name: 'Shop',
          origin: StackOrigin.GROUPED,
          createdBy: null,
          components: [],
        }),
      ),
    ).toBe(404);
    expect(world.stacks.rows).toEqual([]);
  });

  it.each([
    [
      'setting the components',
      (world: StackWorld, id: string) =>
        world.service.setComponents(ADMIN, PROJECT_A, id, {
          components: [{ applicationId: 'web' }],
        }),
    ],
    [
      'renaming',
      (world: StackWorld, id: string) =>
        world.service.update(ADMIN, PROJECT_A, id, { name: 'New' }),
    ],
    [
      'dissolving',
      (world: StackWorld, id: string) =>
        world.service.dissolve(ADMIN, PROJECT_A, id),
    ],
  ])(
    'refuses %s when an application nobody checked joined the stack',
    async (_what, change) => {
      const world = stackWorld();
      world.app('web');
      const late = world.app('late');
      const stack = await saved(world, 'web');
      world.waiting.meanwhile = () =>
        Object.assign(late, { stackId: stack.id, componentName: 'late' });
      expect(await codeOf(change(world, stack.id))).toBe('STACK_CHANGED');
      await change(world, stack.id);
    },
  );

  it('refuses an application that joined the install of a component meanwhile', async () => {
    const world = stackWorld();
    world.install('wiki', ['app']);
    const stack = await saved(world, 'wiki-app');
    world.waiting.meanwhile = () =>
      world.app('wiki-late', { metadata: { catalogInstallId: 'wiki' } });
    expect(
      await codeOf(
        world.service.setComponents(ADMIN, PROJECT_A, stack.id, {
          components: [{ applicationId: 'wiki-app' }],
        }),
      ),
    ).toBe('STACK_CHANGED');
  });
});
