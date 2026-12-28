jest.mock('@kubernetes/client-node', () => ({}));

import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { APPLICATION_CEILING_CODE } from '../../auth/utils/credential-ceiling.util';
import { IAM_ROLE } from '../../iam/constants/iam-roles';
import {
  ADMIN,
  BOB,
  PROJECT_A,
  PROJECT_B,
  StackWorld,
  codeOf,
  grant,
  stackWorld,
} from '../testing/stack-world';

const UNKNOWN = '33333333-3333-4333-8333-333333333333';
const PASSWORD = 'hunter2';

const create = (world: StackWorld, ids: string[], user = ADMIN) =>
  world.service.create(user, PROJECT_A, {
    name: 'Shop',
    components: ids.map((applicationId) => ({ applicationId })),
  });

const nameOf = (stacks: Array<{ name: string }>) => stacks.map((s) => s.name);

/** Every way in, each on the same project and stack. */
const routes = (world: StackWorld, user: typeof ADMIN, stackId: string) => ({
  list: (p: string) => world.service.list(user, p),
  get: (p: string) => world.service.get(user, p, stackId),
  suggest: (p: string) => world.service.suggest(user, p, 'web'),
  create: (p: string) =>
    world.service.create(user, p, {
      name: 'Mine',
      components: [{ applicationId: 'web' }],
    }),
  setComponents: (p: string) =>
    world.service.setComponents(user, p, stackId, {
      components: [{ applicationId: 'web' }],
    }),
  update: (p: string) => world.service.update(user, p, stackId, { name: 'X' }),
  dissolve: (p: string) => world.service.dissolve(user, p, stackId),
});

describe('who reaches the stacks of a project', () => {
  const prepared = async (...bindings: object[]) => {
    const world = stackWorld(bindings);
    world.app('web');
    world.app('bill', { projectId: PROJECT_B });
    const stack = await create(world, ['web']);
    return { world, stack };
  };

  it('refuses on every route of project B a person of project A', async () => {
    const { world, stack } = await prepared(grant({ project: 'shop' }));
    const before = world.snapshot();
    for (const [route, call] of Object.entries(routes(world, BOB, stack.id))) {
      expect([route, await codeOf(call(PROJECT_B))]).toEqual([route, 403]);
    }
    expect(world.snapshot()).toBe(before);
    expect(nameOf(await world.service.list(BOB, PROJECT_A))).toEqual(['Shop']);
  });

  it('refuses on every route of project B a key limited to project A, even an administrator’s', async () => {
    const { world, stack } = await prepared();
    const key = { ...ADMIN, projectIds: [PROJECT_A] };
    const before = world.snapshot();
    for (const [route, call] of Object.entries(routes(world, key, stack.id))) {
      expect([route, await codeOf(call(PROJECT_B))]).toEqual([
        route,
        APPLICATION_CEILING_CODE,
      ]);
    }
    expect(world.snapshot()).toBe(before);
    expect(nameOf(await world.service.list(key, PROJECT_A))).toEqual(['Shop']);
  });

  it('does not find a stack of one project under the id of another, whoever asks', async () => {
    const { world, stack } = await prepared();
    const { get, setComponents, update, dissolve } = routes(
      world,
      ADMIN,
      stack.id,
    );
    for (const call of [get, setComponents, update, dissolve]) {
      expect(await codeOf(call(PROJECT_B))).toBe(404);
    }
  });

  it('says the same of a project that does not exist and of one that is not theirs', async () => {
    const { world } = await prepared(grant({ project: 'shop' }));
    expect(await codeOf(world.service.list(BOB, UNKNOWN))).toBe(403);
    expect(await codeOf(world.service.list(ADMIN, UNKNOWN))).toBe(404);
  });

  it('lets a person who only reads look, and change nothing', async () => {
    const { world, stack } = await prepared(
      grant({ project: 'shop' }, IAM_ROLE.VIEWER),
    );
    const before = world.snapshot();
    const { get, ...rest } = routes(world, BOB, stack.id);
    await expect(get(PROJECT_A)).resolves.toMatchObject({ name: 'Shop' });
    for (const route of [
      'create',
      'setComponents',
      'update',
      'dissolve',
    ] as const) {
      expect([route, await codeOf(rest[route](PROJECT_A))]).toEqual([
        route,
        403,
      ]);
    }
    expect(world.snapshot()).toBe(before);
  });

  it('says of a copy that it holds the data of its original, for as long as it is there', async () => {
    const world = stackWorld([]);
    world.app('web');
    const { id } = await create(world, ['web']);
    const read = () => world.service.get(ADMIN, PROJECT_A, id);
    expect((await read()).copiedData).toBeNull();
    const copiedData = { from: 'Shop', at: '2026-12-27', notAnonymized: true };
    world.stacks.rows.find((s) => s.id === id).copiedData = copiedData;
    expect((await read()).copiedData).toEqual({
      ...copiedData,
      reachesOriginal: true,
    });
  });

  it.each(['a temporary instance', 'a permanent copy'])(
    'says while its applications are stopped for %s, and no longer than that',
    async (which) => {
      const world = stackWorld([]);
      world.app('web');
      const { id } = await create(world, ['web']);
      const notices = async () =>
        (await world.service.get(ADMIN, PROJECT_A, id)).notices.map(
          (n) => `${n.kind}: ${n.message}`,
        );
      const stop: Record<string, unknown> = {
        state: 'asked',
        at: '2026-12-27T10:00:00.000Z',
        until: new Date(Date.now() + 60_000).toISOString(),
        apps: ['web'],
        workloads: [{ kind: 'Deployment', name: 'web', pausedAt: 'then' }],
      };
      const data = { runs: [], real: { stop } };
      if (which.startsWith('a temporary')) {
        world.instances.rows.push({ id: 'i', stackId: id, data } as never);
      } else {
        world.stacks.rows.push({
          id: 'c',
          cloning: { state: 'making', from: { stackId: id }, data },
        } as never);
      }
      expect(await notices()).toEqual([]);
      stop.state = 'stopped';
      expect((await notices()).join()).toMatch(
        /^stopped-for-copy: Since 10:00 UTC on 27 Dec.* start again by/,
      );
      const [notice] = (await world.service.get(ADMIN, PROJECT_A, id)).notices;
      expect(notice.instanceId).toBe(
        which.startsWith('a temporary') ? 'i' : undefined,
      );
      stop.until = '2026-12-27T10:15:00.000Z';
      world.paused.at.web = 'then';
      expect((await notices()).join()).toContain('not all of them did');
      world.paused.silent = true;
      expect((await notices()).join()).toContain('cannot see whether they did');
      expect(stop.endedAt).toBeUndefined();
      world.paused.silent = false;
      world.paused.at.web = 'by another pause';
      expect(await notices()).toEqual([]);
      expect(stop.endedAt).toEqual(expect.any(String));
    },
  );

  it('shows only the components the caller may read, and says some are missing', async () => {
    const world = stackWorld([
      grant({ slugs: ['web-x1'], project: 'shop' }, IAM_ROLE.VIEWER),
    ]);
    world.app('web');
    world.app('api');
    world.app('other');
    const stack = await create(world, ['web', 'api']);

    const seen = await world.service.list(BOB, PROJECT_A);
    expect(seen.map((s) => [s.name, s.partial])).toEqual([['Shop', true]]);
    expect(nameOf(seen[0].components)).toEqual(['web']);
    expect(JSON.stringify(seen)).not.toContain('api');
    expect(
      nameOf((await world.service.get(BOB, PROJECT_A, stack.id)).components),
    ).toEqual(['web']);
    expect((await world.service.get(ADMIN, PROJECT_A, stack.id)).partial).toBe(
      false,
    );
  });

  it('keeps the addresses a stack uses from who may not read all of it', async () => {
    const world = stackWorld([
      grant({ slugs: ['web-x1'], project: 'shop' }, IAM_ROLE.VIEWER),
    ]);
    world.app('web');
    world.app('api');
    const stack = await create(world, ['web', 'api']);
    world.stacks.rows[0].sharedDependencies = [
      { name: 'crm', address: 'crm.internal', onCopy: 'share' as never },
    ];
    const seenBy = async (user: typeof BOB) =>
      (await world.service.get(user, PROJECT_A, stack.id)).sharedDependencies;
    expect(await seenBy(BOB)).toMatchObject([
      { name: 'crm', address: null, unavailable: true },
    ]);
    expect(await seenBy(ADMIN)).toMatchObject([
      { address: 'crm.internal', unavailable: false },
    ]);
  });

  it('says a shared dependency was deleted, apart from one the caller cannot see', async () => {
    const world = stackWorld([grant({ project: 'shop' })]);
    world.app('web');
    const mail = world.app('mail', { projectId: PROJECT_B });
    const { id } = await world.service.create(ADMIN, PROJECT_A, {
      name: 'Shop',
      components: [{ applicationId: 'web' }],
      sharedDependencies: [
        { name: 'smtp', applicationId: 'mail' },
        { name: 'cdn', address: 'cdn.example.com' },
      ],
    });
    const seen = async () =>
      (await world.service.get(BOB, PROJECT_A, id)).sharedDependencies.map(
        (d) => [d.name, d.unavailable, d.deleted],
      );
    expect(await seen()).toEqual([
      ['smtp', true, false],
      ['cdn', false, false],
    ]);
    mail.deletedAt = new Date();
    expect((await seen())[0]).toEqual(['smtp', true, true]);
  });

  it('says what a catalog install in it is called, and where it is once it runs', async () => {
    const world = stackWorld([
      grant({ project: 'shop', slugs: ['wiki-web-x1'] }, IAM_ROLE.VIEWER),
    ]);
    const install = world.install('wiki', ['web', 'db'], {
      displayName: 'Our wiki',
      resolvedFqdn: 'wiki.example.test',
      status: 'INSTALLING' as never,
    });
    const seen = async (user = ADMIN) => {
      const [{ components }] = await world.service.list(user, PROJECT_A);
      return components.map((c) => [c.catalogInstallName, c.catalogInstallUrl]);
    };
    expect(await seen()).toEqual([['Our wiki', null]]);
    install.status = 'RUNNING' as never;
    expect(await seen()).toEqual([['Our wiki', 'https://wiki.example.test']]);
    expect(await seen(BOB)).toEqual([['Our wiki', null]]);
    await world.service.create(ADMIN, PROJECT_A, {
      name: 'Docs',
      components: [{ applicationId: 'wiki-web' }],
    });
    expect(await seen()).toEqual([['Our wiki', 'https://wiki.example.test']]);
    expect(await seen(BOB)).toEqual([['Our wiki', null]]);
  });

  it('asks nothing about a component that was moved to another cluster', async () => {
    const world = stackWorld([
      grant({ project: 'shop', clusterId: 'c1' }, IAM_ROLE.OPERATOR),
    ]);
    world.app('web');
    const api = world.app('api');
    const stack = await create(world, ['web', 'api']);
    api.clusterId = 'c2';
    await world.service.dissolve(BOB, PROJECT_A, stack.id);
    expect(world.stacks.rows[0].deletedAt).toBeTruthy();
    expect([api.stackId, api.deletedAt]).toEqual([null, null]);
  });

  it('hides a stack none of whose components the caller may read', async () => {
    const world = stackWorld([
      grant({ slugs: ['other-x1'], project: 'shop' }, IAM_ROLE.VIEWER),
    ]);
    world.app('web');
    world.app('other');
    const stack = await create(world, ['web']);
    expect(nameOf(await world.service.list(BOB, PROJECT_A))).toEqual(['other']);
    expect(await codeOf(world.service.get(BOB, PROJECT_A, stack.id))).toBe(404);
  });

  it('lets a key limited to one application read its part, and group nothing', async () => {
    const world = stackWorld();
    world.app('web');
    world.app('api');
    const stack = await create(world, ['web', 'api']);
    const key = { ...ADMIN, applicationIds: ['web'] };
    const seen = await world.service.get(key, PROJECT_A, stack.id);
    expect(nameOf(seen.components)).toEqual(['web']);
    expect(await codeOf(world.service.dissolve(key, PROJECT_A, stack.id))).toBe(
      APPLICATION_CEILING_CODE,
    );
  });
});

describe('the list', () => {
  it('shows installs and single applications as stacks of their own, writing nothing', async () => {
    const world = stackWorld();
    world.app('web');
    world.app('gone', { deletedAt: new Date() });
    world.app('flui-api', { category: 'system' as never });
    world.app('old', { projectId: null, k8sNamespace: 'p-shop' });
    world.install('wiki', ['app', 'db']);
    const before = world.snapshot();

    const stacks = await world.service.list(ADMIN, PROJECT_A);

    expect(stacks.map((s) => [s.id, s.saved, s.origin])).toEqual([
      ['app:old', false, null],
      ['app:web', false, null],
      ['install:wiki', false, null],
    ]);
    expect(
      stacks[2].components.map((c) => [
        c.name,
        c.applications.map((a) => a.componentName),
      ]),
    ).toEqual([['wiki', ['wiki-app', 'wiki-db']]]);
    expect(
      await world.service.get(ADMIN, PROJECT_A, 'install:wiki'),
    ).toMatchObject({ id: 'install:wiki', saved: false, notices: [] });
    expect(world.snapshot()).toBe(before);
  });

  it('no longer lists apart what is in a saved stack, and does again once it is dissolved', async () => {
    const world = stackWorld();
    world.app('web');
    world.install('wiki', ['app', 'db']);
    const stack = await create(world, ['web', 'wiki-app']);
    expect(nameOf(await world.service.list(ADMIN, PROJECT_A))).toEqual([
      'Shop',
    ]);
    await world.service.dissolve(ADMIN, PROJECT_A, stack.id);
    expect(nameOf(await world.service.list(ADMIN, PROJECT_A))).toEqual([
      'web',
      'wiki',
    ]);
  });

  it('asks to save a group before changing it', async () => {
    const world = stackWorld();
    world.app('web');
    expect(
      await codeOf(
        world.service.update(ADMIN, PROJECT_A, 'app:web', { name: 'x' }),
      ),
    ).toBe('STACK_NOT_SAVED');
    expect(await codeOf(world.service.get(ADMIN, PROJECT_A, 'app:no'))).toBe(
      404,
    );
  });

  it('keeps a stack whose applications were all deleted, empty', async () => {
    const world = stackWorld();
    const web = world.app('web');
    const stack = await create(world, ['web']);
    web.deletedAt = new Date();
    expect(await world.service.list(ADMIN, PROJECT_A)).toMatchObject([
      { id: stack.id, components: [], partial: false },
    ]);
    await world.service.dissolve(ADMIN, PROJECT_A, stack.id);
    expect(await world.service.list(ADMIN, PROJECT_A)).toEqual([]);
  });
});

describe('making and changing a stack', () => {
  it('groups applications of different repositories', async () => {
    const world = stackWorld();
    world.app('web', { sourceConfig: { repositoryId: 'r1' } as never });
    world.app('api', { sourceConfig: { repositoryId: 'r2' } as never });
    expect(await create(world, ['web', 'api'])).toMatchObject({
      saved: true,
      origin: 'grouped',
      slug: 'shop',
      components: [{ name: 'api' }, { name: 'web' }],
    });
  });

  it('refuses to touch the rest of an install the caller may not change', async () => {
    const world = stackWorld([grant({ owner: BOB.userId })]);
    world.project(PROJECT_A).ownerUserId = BOB.userId;
    world.install('wiki', ['app', 'db']);
    const [mine, theirs] = world.apps.rows;
    mine.userId = BOB.userId;
    theirs.userId = 'someone-else';
    const before = world.snapshot();
    await expect(create(world, ['wiki-app'], BOB)).rejects.toThrow(
      'This would change applications you do not have access to',
    );
    expect(world.snapshot()).toBe(before);

    theirs.userId = BOB.userId;
    await expect(create(world, ['wiki-app'], BOB)).resolves.toMatchObject({
      components: [{ name: 'wiki' }],
    });
  });

  it('names an application of another project only to who may read it there', async () => {
    const world = stackWorld([grant({ project: 'shop' })]);
    world.app('web');
    world.app('bill', { projectId: PROJECT_B });
    expect(await codeOf(create(world, ['web', 'bill']))).toBe(
      'STACK_COMPONENT_ELSEWHERE',
    );
    expect(await codeOf(create(world, ['web', 'bill'], BOB))).toBe(404);
    expect(await codeOf(create(world, ['web', UNKNOWN], BOB))).toBe(404);
  });

  it('keeps the shared dependencies when they are not given, and those the caller cannot see', async () => {
    const world = stackWorld([grant({ project: 'shop' })]);
    world.app('web');
    world.app('api');
    world.app('mail', { projectId: PROJECT_B });
    const { id } = await world.service.create(ADMIN, PROJECT_A, {
      name: 'Shop',
      components: [{ applicationId: 'web' }],
      sharedDependencies: [
        { name: 'smtp', applicationId: 'mail' },
        { name: 'cdn', address: 'https://cdn.example.com' },
      ],
    });
    const components = [{ applicationId: 'web' }, { applicationId: 'api' }];

    const kept = await world.service.setComponents(BOB, PROJECT_A, id, {
      components,
    });
    expect(kept.sharedDependencies).toMatchObject([
      { name: 'smtp', applicationId: null, unavailable: true },
      { name: 'cdn', address: 'https://cdn.example.com', unavailable: false },
    ]);

    await world.service.setComponents(BOB, PROJECT_A, id, {
      components,
      sharedDependencies: [],
    });
    expect(world.stacks.rows[0].sharedDependencies).toEqual([
      { name: 'smtp', applicationId: 'mail', onCopy: 'share' },
    ]);
  });

  it.each([
    ['neither an application nor an address', { name: 'x' }, 400],
    ['both', { name: 'x', applicationId: 'web', address: 'h' }, 400],
    ['an application nobody knows', { name: 'x', applicationId: 'no' }, 404],
    [
      'the name of a component',
      { name: 'web', address: 'h' },
      'STACK_COMPONENT_NAME_TAKEN',
    ],
  ])('refuses a shared dependency with %s', async (_what, dependency, code) => {
    const world = stackWorld();
    world.app('web');
    const made = world.service.create(ADMIN, PROJECT_A, {
      name: 'Shop',
      components: [{ applicationId: 'web', name: 'web' }],
      sharedDependencies: [dependency],
    });
    expect(await codeOf(made)).toBe(code);
    expect(world.stacks.rows).toEqual([]);
  });
});

describe('what Flui notices and proposes', () => {
  const connected = () => {
    const world = stackWorld();
    world.app('web', {
      env: [
        { name: 'API_URL', value: 'http://api-x1-svc.p-shop:80' },
        {
          name: 'DATABASE_URL',
          secret: true,
          value: `sealed:postgres://u:${PASSWORD}@pg-x1-svc.p-shop.svc.cluster.local:5432/db`,
        },
        { name: 'BROKEN', secret: true, value: 'cannot be opened' },
      ] as never,
    });
    world.app('api');
    world.app('pg');
    world.app('mail', { projectId: PROJECT_B });
    world.app('cache');
    world.app('stranger');
    world.services.rows.push({
      applicationId: 'web',
      name: 'cache',
      bbApplicationId: 'cache',
      deletedAt: null,
    } as ApplicationServiceEntity);
    return world;
  };

  it('proposes what an application uses, encrypted variables included, without a value and without grouping', async () => {
    const world = connected();
    const before = world.snapshot();
    const found = await world.service.suggest(ADMIN, PROJECT_A, 'web');

    expect(
      found.components.map((c) => [
        c.name,
        c.reasons.map((r) => [r.source, r.variable]),
      ]),
    ).toEqual([
      ['api', [['variable', 'API_URL']]],
      ['cache', [['attached-service', undefined]]],
      ['pg', [['variable', 'DATABASE_URL']]],
    ]);
    expect(found.sharedDependencies).toEqual([]);
    const said = JSON.stringify(found);
    expect(said).not.toContain(PASSWORD);
    expect(said).not.toContain('postgres://');
    expect(said).not.toContain('svc');
    expect(world.snapshot()).toBe(before);
  });

  it('proposes as shared what is in another project or another stack', async () => {
    const world = connected();
    world.apps.rows
      .find((a) => a.id === 'web')!
      .env!.push({
        name: 'SMTP',
        value: 'mail-x1-svc.p-billing.svc.cluster.local:25',
      } as never);
    await world.service.create(ADMIN, PROJECT_A, {
      name: 'Data',
      components: [{ applicationId: 'pg' }],
    });
    const found = await world.service.suggest(ADMIN, PROJECT_A, 'web');
    expect(nameOf(found.components)).toEqual(['api', 'cache']);
    expect(nameOf(found.sharedDependencies)).toEqual(['mail', 'pg']);
  });

  it('proposes nothing the caller may not read', async () => {
    const world = connected();
    const key = { ...ADMIN, applicationIds: ['web', 'api'] };
    const found = await world.service.suggest(key, PROJECT_A, 'web');
    expect(nameOf(found.components)).toEqual(['api']);
    expect(await codeOf(world.service.suggest(key, PROJECT_A, 'pg'))).toBe(404);
  });

  it('points out a link to something that is neither a component nor declared', async () => {
    const world = connected();
    const stack = await world.service.create(ADMIN, PROJECT_A, {
      name: 'Shop',
      components: [{ applicationId: 'web' }, { applicationId: 'api' }],
      sharedDependencies: [{ name: 'cache', applicationId: 'cache' }],
    });
    expect(stack.notices).toEqual([
      {
        kind: 'undeclared-link',
        message:
          '"web" uses "pg" through DATABASE_URL, which is not in this stack. Add it as a component or as a shared dependency.',
        applicationId: 'web',
        linkedApplicationId: 'pg',
        variable: 'DATABASE_URL',
      },
    ]);
    expect(JSON.stringify(stack)).not.toContain(PASSWORD);
  });

  it('points out a deleted dependency and a component moved to another cluster', async () => {
    const world = stackWorld();
    world.app('web');
    const api = world.app('api');
    const mail = world.app('mail');
    const { id } = await world.service.create(ADMIN, PROJECT_A, {
      name: 'Shop',
      components: [{ applicationId: 'web' }, { applicationId: 'api' }],
      sharedDependencies: [{ name: 'smtp', applicationId: 'mail' }],
    });
    mail.deletedAt = new Date();
    api.clusterId = 'c2';

    const stack = await world.service.get(ADMIN, PROJECT_A, id);
    expect(nameOf(stack.components)).toEqual(['web']);
    expect(stack.notices.map((n) => n.kind)).toEqual([
      'dependency-gone',
      'component-moved',
    ]);
    expect(
      (await world.service.list(ADMIN, PROJECT_A)).map((s) => s.id),
    ).toEqual(['app:api', id]);
  });
});
