jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ForbiddenException } from '@nestjs/common';
import { ApiKeysController } from './api-keys.controller';
import { AuthenticatedUser } from '../interfaces/authenticated-user.interface';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateApiKeyDto } from '../dto/create-api-key.dto';
import { UpdateApiKeyApplicationsDto } from '../dto/update-api-key-applications.dto';
import { UpdateApiKeyProjectsDto } from '../dto/update-api-key-projects.dto';
import { UpdateApiKeyTemporaryInstancesDto } from '../dto/update-api-key-temporary-instances.dto';
import { CURRENT_API_KEY_ID } from '../strategies/api-key.strategy';
import { MCP_SCOPE } from '../../mcp/constants/mcp-scopes';

const SCOPED = [MCP_SCOPE.APP_READ];

function setup(target: Record<string, unknown> = {}) {
  const row = {
    id: 'k1',
    name: 'target',
    revoked: false,
    createdAt: new Date(0),
    scopes: null,
    applicationIds: null,
    projectIds: null,
    temporaryInstancesOnly: null as boolean | null,
    ...target,
  };
  const written = jest.fn((change: object) => ({ ...row, ...change }));
  const keys = {
    generateApiKey: jest.fn(
      async (_n, _u, _e, scopes, applicationIds, projectIds, instances) => ({
        entity: {
          ...row,
          scopes,
          applicationIds,
          projectIds,
          temporaryInstancesOnly: instances,
        },
        plaintext: 'flui_x',
      }),
    ),
    findOwned: jest.fn(async () => row),
    findById: jest.fn(async () => row),
    revokeById: jest.fn(async () => true),
    updateScopes: jest.fn(async () => row),
    updateLimits: jest.fn(async (_id, _user, change, check) => {
      check?.({
        applicationIds: row.applicationIds,
        projectIds: row.projectIds,
        temporaryInstancesOnly: row.temporaryInstancesOnly,
        ...change,
      });
      return written(change);
    }),
  };
  const policy = {
    resolveAccess: async () => ({ isVisitor: false }),
    can: () => true,
  };
  const controller = new ApiKeysController(
    keys as never,
    policy as never,
    {} as never,
  );
  return { controller, keys, written };
}

const as = (credential: Partial<AuthenticatedUser>) => ({
  user: {
    userId: 'u1',
    email: 'u1@example.test',
    roles: {},
    isAdmin: true,
    ...credential,
  } as AuthenticatedUser,
});

describe('a key never makes one that reaches further than itself', () => {
  const previous = process.env.AUTH_MODE;
  beforeAll(() => {
    process.env.AUTH_MODE = 'oidc';
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = previous;
  });

  it.each([
    ['unscoped, from a scoped key', { scopes: SCOPED }, { unscoped: true }],
    [
      'without limits, from a key of one project',
      { projectIds: ['p1'] },
      { unscoped: true },
    ],
    [
      'scoped but without limits, from a key of one project',
      { projectIds: ['p1'] },
      { scopes: SCOPED },
    ],
    [
      'for another project',
      { projectIds: ['p1'] },
      { unscoped: true, projectIds: ['p1', 'p2'] },
    ],
    [
      'for an application its own list does not name',
      { projectIds: ['p1'] },
      { unscoped: true, projectIds: ['p1'], applicationIds: ['a9'] },
    ],
    [
      'for another application',
      { applicationIds: ['a1'] },
      { unscoped: true, applicationIds: ['a2'] },
    ],
  ])('refuses one %s', async (_name, credential, dto) => {
    const { controller, keys } = setup();
    await expect(
      controller.createApiKey(as(credential), { name: 'n', ...dto } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(keys.generateApiKey).not.toHaveBeenCalled();
  });

  it.each([
    ['a session', {}, { unscoped: true }],
    [
      'a key of two projects, for one of them',
      { projectIds: ['p1', 'p2'] },
      { unscoped: true, projectIds: ['p2'] },
    ],
    [
      'a key with both lists, for one application',
      { projectIds: ['p1'], applicationIds: ['a1'] },
      { unscoped: true, applicationIds: ['a1'] },
    ],
  ])('still lets %s', async (_name, credential, dto) => {
    const { controller, keys } = setup();
    await controller.createApiKey(as(credential), {
      name: 'n',
      ...dto,
    } as never);
    expect(keys.generateApiKey).toHaveBeenCalledTimes(1);
  });

  it('does not let a limited key lift or widen the limits of a key, its own included', async () => {
    const { controller, written } = setup({ projectIds: ['p1'] });
    const req = as({ projectIds: ['p1'] });
    for (const attempt of [
      () => controller.updateApiKeyProjects('k1', {} as never, req),
      () =>
        controller.updateApiKeyProjects(
          'k1',
          { projectIds: ['p1', 'p2'] } as never,
          req,
        ),
      () =>
        controller.updateApiKeyApplications(
          'k1',
          { applicationIds: ['a9'] } as never,
          req,
        ),
    ]) {
      await expect(attempt()).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(written).not.toHaveBeenCalled();
  });

  it('leaves to a person what an agent asks for its own key', async () => {
    const { controller, written } = setup({
      projectIds: ['p1'],
      scopes: SCOPED,
    });
    await controller.updateApiKeyProjects(
      'k1',
      { projectIds: ['p1', 'p2'] } as never,
      as({ projectIds: ['p1'], scopes: SCOPED }),
    );
    expect(written).toHaveBeenCalledTimes(1);
  });

  it('leaves a person in a session free to change any of their keys', async () => {
    const { controller, written } = setup({ projectIds: ['p1'] });
    await controller.updateApiKeyProjects('k1', {} as never, as({}));
    expect(written).toHaveBeenCalledTimes(1);
  });

  it('does not let a limited key change what a wider key may do', async () => {
    const { controller, keys } = setup({ scopes: SCOPED });
    await expect(
      controller.updateApiKeyScopes(
        'k1',
        { add: [MCP_SCOPE.APP_WRITE] } as never,
        as({ projectIds: ['p1'] }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(keys.updateScopes).not.toHaveBeenCalled();
  });

  it('does not let a key make one that outlives it', async () => {
    const end = new Date('2030-01-01T00:00:00Z');
    const { controller, keys } = setup({ expiresAt: end });
    const req = { ...as({}), [CURRENT_API_KEY_ID]: 'k1' };
    for (const expiresAt of [undefined, '2031-01-01T00:00:00Z']) {
      await controller.createApiKey(req, {
        name: 'n',
        unscoped: true,
        expiresAt,
      } as never);
    }
    await controller.createApiKey(req, {
      name: 'n',
      unscoped: true,
      expiresAt: '2029-01-01T00:00:00Z',
    } as never);
    expect(keys.generateApiKey.mock.calls.map((call) => call[2])).toEqual([
      end,
      end,
      new Date('2029-01-01T00:00:00Z'),
    ]);
  });
});

describe('a key limited to temporary instances', () => {
  const previous = process.env.AUTH_MODE;
  beforeAll(() => {
    process.env.AUTH_MODE = 'oidc';
  });
  afterAll(() => {
    process.env.AUTH_MODE = previous;
  });
  const LIMITED = { temporaryInstancesOnly: true };

  it('is made by a person who asks for one, and says so', async () => {
    const { controller, keys } = setup();
    const made = await controller.createApiKey(as({}), {
      name: 'n',
      unscoped: true,
      ...LIMITED,
    } as never);
    expect(keys.generateApiKey.mock.calls[0][6]).toBe(true);
    expect(made.temporaryInstancesOnly).toBe(true);
    const plain = await controller.createApiKey(as({}), {
      name: 'n',
      unscoped: true,
    } as never);
    expect(plain.temporaryInstancesOnly).toBe(false);
  });

  it('makes only keys with the same limit', async () => {
    const { controller, keys } = setup();
    const make = (dto: object) =>
      controller.createApiKey(as(LIMITED), {
        name: 'n',
        unscoped: true,
        ...dto,
      } as never);
    for (const dto of [
      {},
      { temporaryInstancesOnly: false },
      { projectIds: ['p1'] },
    ]) {
      await expect(make(dto)).rejects.toThrow('temporaryInstancesOnly: true');
    }
    await make(LIMITED);
    expect(keys.generateApiKey).toHaveBeenCalledTimes(1);
  });

  it('keeps the limit of its projects while it makes one', async () => {
    const { controller, keys } = setup();
    await expect(
      controller.createApiKey(as({ ...LIMITED, projectIds: ['p1'] }), {
        name: 'n',
        unscoped: true,
        ...LIMITED,
      } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(keys.generateApiKey).not.toHaveBeenCalled();
  });

  it('cannot lift the limit, from itself or from another key', async () => {
    const { controller, written } = setup(LIMITED);
    await expect(
      controller.updateApiKeyTemporaryInstances(
        'k1',
        { temporaryInstancesOnly: false },
        as(LIMITED),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.updateApiKeyTemporaryInstances(
        'k1',
        { temporaryInstancesOnly: false },
        as({ projectIds: ['p1'] }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(written).not.toHaveBeenCalled();
  });

  it('is limited, or not any more, by a person', async () => {
    const { controller, written } = setup();
    for (const temporaryInstancesOnly of [true, false]) {
      const key = await controller.updateApiKeyTemporaryInstances(
        'k1',
        { temporaryInstancesOnly },
        as({}),
      );
      expect(key.temporaryInstancesOnly).toBe(temporaryInstancesOnly);
    }
    expect(written).toHaveBeenCalledTimes(2);
  });

  it('is limited by yes or no', async () => {
    for (const value of ['yes', 1, null, undefined]) {
      const body = plainToInstance(UpdateApiKeyTemporaryInstancesDto, {
        temporaryInstancesOnly: value,
      });
      expect(await validate(body)).toHaveLength(1);
    }
  });
});

describe('the ids a key is limited to', () => {
  it.each([
    ['nothing', ['']],
    ['two in one', ['p1,p9']],
    ['a name', ['shop']],
  ])('are ids: %s is refused', async (_what, ids) => {
    for (const [dto, field] of [
      [UpdateApiKeyProjectsDto, 'projectIds'],
      [UpdateApiKeyApplicationsDto, 'applicationIds'],
    ] as const) {
      const body = plainToInstance(dto as never, { [field]: ids }) as object;
      expect(await validate(body)).toHaveLength(1);
    }
    const created = plainToInstance(CreateApiKeyDto, {
      name: 'n',
      projectIds: ids,
      applicationIds: ids,
    });
    expect((await validate(created)).map((e) => e.property).sort()).toEqual([
      'applicationIds',
      'projectIds',
    ]);
  });
});

describe('a key never revokes one that reaches further than itself', () => {
  it.each([
    ['an unlimited one, from a key of one project', { projectIds: ['p1'] }, {}],
    [
      'one of another project',
      { projectIds: ['p1'] },
      { projectIds: ['p1', 'p2'] },
    ],
    [
      'an unlimited one, from a key of one application',
      { applicationIds: ['a1'] },
      {},
    ],
    [
      'an unlimited one, from a key of an agent',
      { scopes: SCOPED, projectIds: ['p1'] },
      {},
    ],
    [
      'any other, from a key of an agent without limits',
      { scopes: SCOPED },
      { scopes: SCOPED },
    ],
    [
      'an unlimited one, from a key for temporary instances',
      { temporaryInstancesOnly: true },
      {},
    ],
  ])('refuses %s', async (_name, credential, target) => {
    const { controller, keys } = setup(target);
    await expect(
      controller.revokeApiKey('k1', as(credential)),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(keys.revokeById).not.toHaveBeenCalled();
  });

  it.each([
    ['a session, any of them', as({}), {}],
    [
      'one within its limits',
      as({ projectIds: ['p1', 'p2'] }),
      { projectIds: ['p2'] },
    ],
    [
      'itself',
      { ...as({ projectIds: ['p1'] }), [CURRENT_API_KEY_ID]: 'k1' },
      { projectIds: ['p1', 'p2'] },
    ],
    [
      'itself, when it is of an agent',
      { ...as({ scopes: SCOPED }), [CURRENT_API_KEY_ID]: 'k1' },
      { scopes: SCOPED },
    ],
  ])('still lets it be %s', async (_name, request, target) => {
    const { controller, keys } = setup(target);
    await controller.revokeApiKey('k1', request);
    expect(keys.revokeById).toHaveBeenCalledWith('k1', 'u1');
  });
});
