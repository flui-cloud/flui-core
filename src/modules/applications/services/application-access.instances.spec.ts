import { ForbiddenException } from '@nestjs/common';
import { PolicyEngineService } from '../../iam/services/policy-engine.service';
import { ApplicationAccessService } from './application-access.service';
import { IdentityRole } from '../../auth/entities/user.entity';
import { IAM_ROLE } from '../../iam/constants/iam-roles';
import {
  ALL_PERMISSIONS,
  IAM_PERMISSION,
} from '../../iam/constants/iam-permissions';
import {
  APPLICATION_CEILING_CODE,
  CREDENTIAL_CEILING_CODE,
  INSTANCE_CEILING_CODE,
} from '../../auth/utils/credential-ceiling.util';

const PROJECTS: Record<string, object> = {
  a: { id: 'a', slug: 'shop', ownerUserId: null },
  b: { id: 'b', slug: 'billing', ownerUserId: null },
  mine: { id: 'mine', slug: 'personal-1', ownerUserId: 'u' },
};

function accessWith(...bindings: object[]) {
  const qb: Record<string, unknown> = {};
  qb.where = () => qb;
  qb.orWhere = () => qb;
  qb.getMany = async () => bindings;
  return new ApplicationAccessService(
    new PolicyEngineService(
      { createQueryBuilder: () => qb } as never,
      { find: async () => [] } as never,
    ),
    {
      findOne: async ({ where }: { where: { id: string } }) =>
        PROJECTS[where.id] ?? null,
      findBy: async () => Object.values(PROJECTS),
      manager: { findOne: async () => null },
    } as never,
    {
      findOne: async () => ({ name: 'prod', provider: 'hetzner' }),
      findBy: async () => [],
    } as never,
    {} as never,
  );
}

const grant = (selector: object, role: string = IAM_ROLE.OPERATOR) => ({
  role,
  scopeType: 'selector',
  scopeRef: null,
  selector,
});
const PERSON = {
  userId: 'u',
  email: 'bob@acme.com',
  role: IdentityRole.USER,
  isAdmin: false,
};
const ADMIN = { ...PERSON, isAdmin: true };
const LIMITED = { ...ADMIN, temporaryInstancesOnly: true };

const app = (over: object = {}) =>
  ({
    id: 'app-1',
    slug: 'api',
    category: 'user',
    kind: 'web',
    projectId: 'a',
    clusterId: 'c',
    userId: 'someone',
    stackInstanceId: null,
    ...over,
  }) as never;
const inside = (over: object = {}) => app({ stackInstanceId: 'i-1', ...over });
const instance = { projectId: 'a', clusterId: 'c', requestedBy: 'maker' };

describe('a key limited to temporary instances', () => {
  const access = accessWith();

  it('has on a permanent application nothing but reading', async () => {
    const held: string[] = [];
    for (const permission of ALL_PERMISSIONS) {
      if (await access.can(LIMITED as never, permission, app())) {
        held.push(permission);
      }
    }
    expect(held.sort()).toEqual([
      IAM_PERMISSION.APP_READ,
      IAM_PERMISSION.CLUSTER_READ,
    ]);
    await expect(
      access.assertCan(LIMITED as never, IAM_PERMISSION.APP_WRITE, app()),
    ).rejects.toMatchObject({ response: { code: INSTANCE_CEILING_CODE } });
  });

  it('works on what an instance runs, inside its other limits', async () => {
    const write = IAM_PERMISSION.APP_WRITE;
    const key = (over: object) => ({ ...LIMITED, ...over }) as never;
    expect(await access.can(key({}), write, inside())).toBe(true);
    expect(await access.can(key({ projectIds: ['a'] }), write, inside())).toBe(
      true,
    );
    expect(await access.can(key({ projectIds: ['b'] }), write, inside())).toBe(
      false,
    );
    expect(await access.can(key({ projectIds: ['a'] }), write, app())).toBe(
      false,
    );
    expect(
      await access.can(key({ applicationIds: ['app-1'] }), write, app()),
    ).toBe(false);
  });

  it('gives nothing to a person who could not do it anyway', async () => {
    const key = { ...PERSON, temporaryInstancesOnly: true } as never;
    expect(
      await accessWith().can(key, IAM_PERMISSION.APP_WRITE, inside()),
    ).toBe(false);
  });

  it('is told an application is read-only, and none of its values', async () => {
    const seen = await access.summarise(LIMITED as never, [
      app(),
      inside({ id: 'app-2' }),
    ]);
    expect(seen.get('app-1')).toMatchObject({
      readOnly: true,
      dataAccess: false,
    });
    expect(seen.get('app-2')).toMatchObject({
      readOnly: false,
      dataAccess: true,
    });
  });

  it('creates applications only inside an instance, and puts nothing on display', async () => {
    const target = { projectId: 'a', clusterId: 'c' };
    await expect(
      access.assertCanCreate(LIMITED as never, target),
    ).rejects.toMatchObject({ response: { code: INSTANCE_CEILING_CODE } });
    await expect(
      access.assertCanCreate(LIMITED as never, { ...target, inInstance: true }),
    ).resolves.toBeDefined();
    expect(await access.mayPublishShowcase(LIMITED as never)).toBe(false);
    expect(await access.mayPublishShowcase(ADMIN as never)).toBe(true);
  });

  it('reads a project and changes nothing in it', async () => {
    const at = { projectId: 'a' };
    const can = (action: string) =>
      access.canInProject(LIMITED as never, action, at);
    expect(await can(IAM_PERMISSION.APP_READ)).toBe(true);
    for (const action of ['app:write', 'app:create', 'data:access']) {
      expect([action, await can(action)]).toEqual([action, false]);
    }
    await expect(
      access.assertCanInProject(LIMITED as never, 'app:write', at),
    ).rejects.toMatchObject({ response: { code: INSTANCE_CEILING_CODE } });
  });
});

describe('who may do what with a temporary instance', () => {
  const ACTS = ['read', 'create', 'update', 'extend', 'delete'] as const;
  const allowed = async (
    access: ApplicationAccessService,
    user: object,
    target: object = instance,
  ) => {
    const can: string[] = [];
    for (const act of ACTS) {
      if (await access.canOnInstance(user as never, act, target as never)) {
        can.push(act);
      }
    }
    return can;
  };

  it('is whoever holds the permission on its project', async () => {
    const shop = { project: 'shop' };
    expect(await allowed(accessWith(grant(shop)), PERSON)).toEqual([...ACTS]);
    expect(
      await allowed(accessWith(grant(shop, IAM_ROLE.VIEWER)), PERSON),
    ).toEqual(['read']);
    expect(
      await allowed(accessWith(grant({ project: 'billing' })), PERSON),
    ).toEqual([]);
  });

  it('leaves to whoever asked for it, without the project any more, only removing it', async () => {
    const access = accessWith(grant({ owner: 'u' }));
    const asked = { ...instance, requestedBy: 'u' };
    expect(await allowed(access, PERSON, asked)).toEqual(['delete']);
    expect(await allowed(access, PERSON)).toEqual([]);
    expect(await allowed(accessWith(), PERSON, asked)).toEqual([]);
  });

  it('is a limited key too, in the projects it was given', async () => {
    const access = accessWith();
    const key = (over: object) => ({ ...LIMITED, ...over });
    expect(await allowed(access, key({ projectIds: ['a'] }))).toEqual([
      ...ACTS,
    ]);
    expect(await allowed(access, key({ projectIds: ['b'] }))).toEqual([]);
    expect(await allowed(access, key({ applicationIds: ['app-1'] }))).toEqual(
      [],
    );
    expect(await allowed(access, key({ scopes: ['mcp:app:read'] }))).toEqual([
      'read',
    ]);
    await expect(
      access.assertCanOnInstance(
        key({ projectIds: ['b'] }) as never,
        'delete',
        instance,
      ),
    ).rejects.toMatchObject({ response: { code: APPLICATION_CEILING_CODE } });
  });
});

describe('copying real data', () => {
  const into = { projectId: 'b', clusterId: 'c' };
  const temporary = { ...into, instance: { requestedBy: 'u' } };
  const copy = (
    access: ApplicationAccessService,
    user: object | undefined,
    sources = [app()],
    destination: object = into,
  ) =>
    access.assertCanCopyData(user as never, sources, destination as never).then(
      () => 'allowed',
      (error: Error & { response?: { code?: string } }) =>
        error.response?.code ?? error.message,
    );
  const maintains = (project: string) =>
    grant({ project }, IAM_ROLE.MAINTAINER);
  const operates = (project: string) => grant({ project });

  it('takes data:copy on the source and creating on the destination', async () => {
    expect(
      await copy(accessWith(maintains('shop'), operates('billing')), PERSON),
    ).toBe('allowed');
    expect(
      await copy(accessWith(operates('shop'), maintains('billing')), PERSON),
    ).toContain(IAM_PERMISSION.DATA_COPY);
    expect(await copy(accessWith(maintains('shop')), PERSON)).toContain(
      IAM_PERMISSION.APP_CREATE,
    );
    expect(await copy(accessWith(), ADMIN)).toBe('allowed');
    expect(await copy(accessWith(), undefined)).not.toBe('allowed');
  });

  it('does not count who asked for the instance as holding its project', async () => {
    const own = accessWith(grant({ owner: 'u' }, IAM_ROLE.MAINTAINER));
    const mine = app({ userId: 'u' });
    expect(await copy(own, PERSON, [mine], temporary)).toContain(
      IAM_PERMISSION.APP_CREATE,
    );
  });

  it('asks about every source', async () => {
    const access = accessWith(maintains('shop'), operates('billing'));
    const other = app({ id: 'app-9', slug: 'ledger', projectId: 'b' });
    expect(await copy(access, PERSON, [app(), other])).toContain('ledger');
    expect(await copy(access, PERSON, [])).not.toBe('allowed');
  });

  it('never copies what the platform runs for itself', async () => {
    for (const own of [{ ownerKind: 'platform' }, { category: 'system' }]) {
      expect(await copy(accessWith(), ADMIN, [app(own)])).not.toBe('allowed');
    }
  });

  it('stays inside the limits of the key', async () => {
    const access = accessWith();
    const key = (over: object) => ({ ...ADMIN, ...over });
    expect(await copy(access, key({ projectIds: ['a', 'b'] }))).toBe('allowed');
    for (const projectIds of [['a'], ['b']]) {
      expect(await copy(access, key({ projectIds }))).toBe(
        APPLICATION_CEILING_CODE,
      );
    }
    expect(
      await copy(access, key({ scopes: ['mcp:app:write', 'mcp:app:read'] })),
    ).toBe(CREDENTIAL_CEILING_CODE);
  });

  it('gives a key limited to instances no real data, only that of an instance', async () => {
    const access = accessWith();
    expect(await copy(access, LIMITED, [app()], temporary)).toBe(
      INSTANCE_CEILING_CODE,
    );
    expect(await copy(access, LIMITED, [inside()], temporary)).toBe('allowed');
    expect(await copy(access, LIMITED, [inside()])).toBe(INSTANCE_CEILING_CODE);
  });

  it('refuses with a 403', async () => {
    await expect(
      accessWith().assertCanCopyData(PERSON as never, [app()], into),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

const holding = (
  stackInstanceId: string | null,
  instance: object | null = null,
) =>
  new ApplicationAccessService(
    {} as never,
    {
      manager: {
        findOne: async (entity: { name: string }) =>
          entity.name === 'StackInstanceEntity'
            ? instance
            : { id: 'app-1', stackInstanceId },
      },
    } as never,
    {} as never,
    {} as never,
  );

describe('an application of a temporary instance that sleeps', () => {
  it('is not changed until it is woken, and any other is', async () => {
    const at = (id: string | null, state: string) =>
      holding(id, { state }).assertAwake('app-1');
    await expect(at('i-1', 'asleep')).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_ASLEEP' },
    });
    await expect(at('i-1', 'ready')).resolves.toBeUndefined();
    await expect(at(null, 'asleep')).resolves.toBeUndefined();
  });
});

describe('an application of a temporary instance with data of the original', () => {
  const PERSON = { userId: 'u' } as never;
  const KEY = { userId: 'u', temporaryInstancesOnly: true } as never;
  const real = (state: string, checked: object = {}) => ({
    state: 'ready',
    data: {
      runs: [{ kind: 'copy' }],
      real: { state, databases: ['db'], copied: ['db'], checked },
    },
  });
  const ANONYMIZED = { db: [{ component: 'api', step: 'anonymize' }] };

  it.each(['copying', 'preparing', 'clearing'])(
    'is touched and read by nobody while it is %s',
    async (state) => {
      const access = holding('i-1', real(state));
      const refused = {
        response: { code: 'STACK_INSTANCE_REAL_DATA_NOT_READY' },
      };
      await expect(access.assertAwake('app-1')).rejects.toMatchObject(refused);
      await expect(
        access.assertDataOpen(PERSON, 'app-1'),
      ).rejects.toMatchObject(refused);
    },
  );

  it('is read by a key limited to temporary instances only once it is anonymized', async () => {
    const bare = holding('i-1', real('ready'));
    await expect(bare.assertDataOpen(PERSON, 'app-1')).resolves.toBeUndefined();
    await expect(bare.assertDataOpen(KEY, 'app-1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      holding('i-1', real('ready', ANONYMIZED)).assertDataOpen(KEY, 'app-1'),
    ).resolves.toBeUndefined();
  });

  const cloneWith = (
    cloning: object | null,
    app: object = {},
  ): ApplicationAccessService =>
    new ApplicationAccessService(
      {} as never,
      {
        manager: {
          findOne: async (entity: { name: string }) =>
            entity.name === 'StackEntity'
              ? cloning && { id: 's-1', cloning }
              : { id: 'app-1', stackId: 's-1', ...app },
        },
      } as never,
      {} as never,
      {} as never,
    );

  it.each(['copying', 'preparing', 'clearing'])(
    'is as closed in a permanent copy while it is %s',
    async (state) => {
      const { data } = real(state);
      const copy = cloneWith({ state: 'failed', realData: {}, data });
      const refused = {
        response: {
          code: 'STACK_INSTANCE_REAL_DATA_NOT_READY',
          message: expect.stringContaining('This copy is being made'),
        },
      };
      await expect(copy.assertAwake('app-1')).rejects.toMatchObject(refused);
      await expect(copy.assertDataOpen(PERSON, 'app-1')).rejects.toMatchObject(
        refused,
      );
    },
  );

  it('opens with the permanent copy, whose first lines stay closed for good', async () => {
    const { data } = real('ready');
    for (const copy of [
      cloneWith({ state: 'making', realData: {}, data }),
      cloneWith({ state: 'making' }),
      cloneWith(null),
    ]) {
      await expect(copy.assertAwake('app-1')).resolves.toBeUndefined();
      await expect(
        copy.assertDataOpen(PERSON, 'app-1'),
      ).resolves.toBeUndefined();
      expect(await copy.linesFrom('app-1')).toBeNull();
    }
    const linesFrom = new Date('2026-12-27T10:00:00Z');
    expect(await cloneWith(null, { linesFrom }).linesFrom('app-1')).toEqual(
      linesFrom,
    );
  });

  it('counts what was saved of it, whatever runs now', async () => {
    const saved = {
      state: 'ready',
      data: { runs: [], saved: { real: real('ready').data.real } },
    };
    await expect(
      holding('i-1', saved).assertDataOpen(KEY, 'app-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
