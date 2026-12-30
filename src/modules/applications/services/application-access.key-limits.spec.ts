import { PolicyEngineService } from '../../iam/services/policy-engine.service';
import { IdentityRole } from '../../auth/entities/user.entity';
import { APPLICATION_CEILING_CODE } from '../../auth/utils/credential-ceiling.util';
import { ApplicationAccessService } from './application-access.service';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const PROJECTS = [
  { id: 'p-shop', slug: 'shop', ownerUserId: null },
  { id: 'p-other', slug: 'other', ownerUserId: null },
  { id: 'p-personal', slug: 'personal', ownerUserId: USER_ID },
];
const GLOBAL_OPERATOR = {
  principalType: 'user',
  principalRef: 'ada@example.com',
  role: 'operator',
  scopeType: 'global',
  scopeRef: null,
  selector: null,
};

const build = (projects = PROJECTS) => {
  const bindings = {
    createQueryBuilder: () => {
      const qb: Record<string, unknown> = {};
      qb.where = () => qb;
      qb.orWhere = () => qb;
      qb.getMany = async () => [GLOBAL_OPERATOR];
      return qb;
    },
  };
  return new ApplicationAccessService(
    new PolicyEngineService(
      bindings as never,
      { find: async () => [] } as never,
    ),
    {
      findOne: async ({ where }: { where: Record<string, string> }) =>
        projects.find((p) =>
          Object.entries(where).every(
            ([key, value]) => p[key as keyof typeof p] === value,
          ),
        ) ?? null,
    } as never,
    { findOne: async () => ({ name: 'prod', provider: 'hetzner' }) } as never,
    { assertCanCreate: jest.fn() } as never,
  );
};

const caller = (over: Record<string, unknown> = {}) =>
  ({
    userId: USER_ID,
    email: 'ada@example.com',
    role: IdentityRole.USER,
    roles: {},
    isAdmin: false,
    ...over,
  }) as never;

const refusal = { response: { code: APPLICATION_CEILING_CODE } };

describe('creating with a key limited to some projects', () => {
  describe.each([
    ['a member', false],
    ['an administrator', true],
  ])('issued by %s', (_who, isAdmin) => {
    const key = (over: Record<string, unknown> = {}) =>
      caller({ isAdmin, projectIds: ['p-shop'], ...over });

    it('creates in a project of its list', async () => {
      await expect(
        build().assertCanCreate(key(), {
          clusterId: 'c1',
          projectId: 'p-shop',
        }),
      ).resolves.toBeDefined();
    });

    it('is refused in another project', async () => {
      await expect(
        build().assertCanCreate(key(), {
          clusterId: 'c1',
          projectId: 'p-other',
        }),
      ).rejects.toMatchObject(refusal);
    });

    it('is refused when no project is named and it would land in the personal one', async () => {
      await expect(
        build().assertCanCreate(key(), { clusterId: 'c1' }),
      ).rejects.toMatchObject(refusal);
    });

    it('creates without naming a project when the personal one is in its list', async () => {
      await expect(
        build().assertCanCreate(key({ projectIds: ['p-personal'] }), {
          clusterId: 'c1',
        }),
      ).resolves.toBeDefined();
    });

    it('is refused when the personal project does not exist yet', async () => {
      await expect(
        build(PROJECTS.slice(0, 2)).assertCanCreate(key(), { clusterId: 'c1' }),
      ).rejects.toMatchObject(refusal);
    });

    it('is refused when it is limited to applications and none is the new one', async () => {
      await expect(
        build().assertCanCreate(
          key({ projectIds: undefined, applicationIds: ['app-1'] }),
          { clusterId: 'c1', projectId: 'p-shop' },
        ),
      ).rejects.toMatchObject(refusal);
    });

    it('may still ask about a cluster when nothing is created in a project', async () => {
      await expect(
        build().assertCanCreate(key(), {
          clusterId: 'c1',
          placesApplication: false,
        }),
      ).resolves.toBeDefined();
    });
  });

  it('a service credential with a limit has no personal project to land in', async () => {
    await expect(
      build().assertCanCreate(
        caller({
          userId: 'cli-service-account',
          isAdmin: true,
          projectIds: ['p-shop'],
        }),
        { clusterId: 'c1' },
      ),
    ).rejects.toMatchObject(refusal);
  });

  it.each([[undefined], [[]]])(
    'changes nothing for a key without limits (%p)',
    async (projectIds) => {
      for (const isAdmin of [true, false]) {
        for (const projectId of ['p-other', undefined]) {
          await expect(
            build().assertCanCreate(caller({ isAdmin, projectIds }), {
              clusterId: 'c1',
              projectId,
            }),
          ).resolves.toBeDefined();
        }
      }
    },
  );
});

describe('deploying over an application that already exists', () => {
  const app = (projectId: string | null) =>
    ({
      id: 'app-1',
      slug: 'api',
      category: 'user',
      kind: 'APPLICATION',
      clusterId: 'c1',
      projectId,
      tags: [],
    }) as never;

  it('is refused to a key limited to another project, even an administrator’s', async () => {
    await expect(
      build().assertCanRedeploy(
        caller({ isAdmin: true, projectIds: ['p-shop'] }),
        app('p-other'),
      ),
    ).rejects.toMatchObject(refusal);
  });

  it('is refused to a key that may only read', async () => {
    await expect(
      build().assertCanRedeploy(
        caller({ isAdmin: true, scopes: ['mcp:app:read'] }),
        app('p-shop'),
      ),
    ).rejects.toThrow(/app:deploy/);
  });

  it('is allowed inside the limits, and without any', async () => {
    await expect(
      build().assertCanRedeploy(
        caller({ projectIds: ['p-shop'] }),
        app('p-shop'),
      ),
    ).resolves.toBeUndefined();
    await expect(
      build().assertCanRedeploy(
        caller({ applicationIds: ['app-1'] }),
        app('p-other'),
      ),
    ).resolves.toBeUndefined();
    await expect(
      build().assertCanRedeploy(caller(), app('p-other')),
    ).resolves.toBeUndefined();
  });
});

describe('acting on one application with a limited key', () => {
  const app = (projectId: string | null) =>
    ({
      id: 'app-1',
      slug: 'api',
      category: 'user',
      clusterId: 'c1',
      projectId,
      tags: [],
    }) as never;

  it.each([
    ['a member', false],
    ['an administrator', true],
  ])('is refused outside the limits, issued by %s', async (_who, isAdmin) => {
    const key = caller({ isAdmin, projectIds: ['p-shop'] });
    await expect(build().can(key, 'app:read', app('p-other'))).resolves.toBe(
      false,
    );
    await expect(
      build().assertCan(key, 'app:read', app('p-other')),
    ).rejects.toMatchObject(refusal);
    await expect(build().can(key, 'app:read', app('p-shop'))).resolves.toBe(
      true,
    );
  });
});

describe('moving an application to another cluster', () => {
  const app = (projectId: string | null) =>
    ({
      id: 'app-1',
      slug: 'db',
      category: 'user',
      clusterId: 'c1',
      projectId,
      tags: [],
    }) as never;
  const withBindings = (bindings: unknown[]) => {
    const service = build();
    const policy = new PolicyEngineService(
      {
        createQueryBuilder: () => {
          const qb: Record<string, unknown> = {};
          qb.where = () => qb;
          qb.orWhere = () => qb;
          qb.getMany = async () => bindings;
          return qb;
        },
      } as never,
      { find: async () => [] } as never,
    );
    Object.assign(service, { policy });
    return service;
  };
  const maintainer = { ...GLOBAL_OPERATOR, role: 'maintainer' };

  it('is refused to a key whose limits do not include it', async () => {
    for (const isAdmin of [true, false]) {
      await expect(
        withBindings([maintainer]).assertCanMigrate(
          caller({ isAdmin, projectIds: ['p-shop'] }),
          app('p-other'),
          'c2',
        ),
      ).rejects.toMatchObject(refusal);
    }
  });

  it('is allowed to a key limited to that application, which holds no app:create', async () => {
    await expect(
      withBindings([maintainer]).assertCanMigrate(
        caller({
          applicationIds: ['app-1'],
          scopes: ['mcp:migration:write'],
        }),
        app('p-other'),
        'c2',
      ),
    ).resolves.toBeUndefined();
  });

  it('is refused on a destination cluster the caller has no say over', async () => {
    const onFirst = {
      ...maintainer,
      scopeType: 'cluster',
      scopeRef: 'c1',
    };
    await expect(
      withBindings([onFirst]).assertCanMigrate(caller(), app('p-shop'), 'c2'),
    ).rejects.toThrow(/destination cluster/);
    await expect(
      withBindings([onFirst]).assertCanMigrate(caller(), app('p-shop'), 'c1'),
    ).resolves.toBeUndefined();
  });

  it('asks nothing new of whoever could already do it', async () => {
    await expect(
      withBindings([maintainer]).assertCanMigrate(caller(), app(null), 'c2'),
    ).resolves.toBeUndefined();
    await expect(
      withBindings([]).assertCanMigrate(
        caller({ isAdmin: true }),
        app(null),
        'c2',
      ),
    ).resolves.toBeUndefined();
  });
});
