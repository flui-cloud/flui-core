jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../../iam/guards/permissions.guard';
import { StandaloneBuildsController } from '../../app-builds/controllers/standalone-builds.controller';
import {
  ACTION_CYCLE_KEY,
  ActionCycleDecl,
} from '../../action-cycle/action-cycle.decorator';
import { CatalogController } from '../../catalog/controllers/catalog.controller';
import { ApplicationsController } from './applications.controller';

const guard = new PermissionsGuard(new Reflector(), {
  check: async () => true,
} as never);

const contextFor = (method: 'create' | 'deployFromYaml', scopes?: string[]) =>
  ({
    getHandler: () => ApplicationsController.prototype[method],
    getClass: () => ApplicationsController,
    switchToHttp: () => ({
      getRequest: () => ({
        method: 'POST',
        params: {},
        user: {
          userId: 'u1',
          email: 'ada@example.com',
          roles: {},
          isAdmin: true,
          scopes,
        },
      }),
    }),
  }) as never;

describe('the two routes that create an application', () => {
  it.each(['create', 'deployFromYaml'] as const)(
    '%s refuses a key that may only read, whoever issued it',
    async (method) => {
      await expect(
        guard.canActivate(contextFor(method, ['mcp:app:read'])),
      ).rejects.toThrow(/app:create/);
    },
  );

  it.each(['create', 'deployFromYaml'] as const)(
    '%s lets through a key that may deploy, and a session',
    async (method) => {
      await expect(
        guard.canActivate(contextFor(method, ['mcp:app:write'])),
      ).resolves.toBe(true);
      await expect(guard.canActivate(contextFor(method))).resolves.toBe(true);
    },
  );
});

describe('an agent that lets something onto the server of Flui', () => {
  it.each([
    ['create', ApplicationsController.prototype.create, undefined],
    [
      'install from a manifest',
      CatalogController.prototype.installFromYaml,
      true,
    ],
  ])('asks a person each time, and says so: %s', (_what, handler, only) => {
    const { clause, everyTime }: ActionCycleDecl = Reflect.getMetadata(
      ACTION_CYCLE_KEY,
      handler,
    );
    const asks = { allowMasterPlacement: true };
    expect(everyTime!.asks(asks)).toBe(true);
    expect(clause!(asks)).toContain('run on that of the control panel');
    expect(everyTime!.asks({})).toBe(false);
    expect(clause!({})).toBeUndefined();
    expect(everyTime!.only).toBe(only);
  });
});

describe('building an image without an application', () => {
  it('asks for the same permission as creating one', async () => {
    const context = {
      ...(contextFor('create', ['mcp:app:read']) as object),
      getHandler: () =>
        StandaloneBuildsController.prototype.triggerStandaloneBuild,
      getClass: () => StandaloneBuildsController,
    } as never;
    await expect(guard.canActivate(context)).rejects.toThrow(/app:create/);
  });
});

describe('deploying a manifest asks about the application it finds', () => {
  const EXISTING = { id: 'app-1', slug: 'api', projectId: 'p-other' };

  const build = (existing: unknown, guest = false) => {
    const access = {
      isSandboxGuest: jest.fn(async () => guest),
      assertCanCreate: jest.fn(async () => ({ isSandbox: guest })),
      assertCanRedeploy: jest.fn(async () => undefined),
    };
    const source = {
      deployFromYaml: jest.fn(
        async (
          _userId: string,
          dto: Record<string, unknown>,
          _email: string,
          opts?: { authorize?: (app: unknown) => Promise<unknown> },
        ) => {
          await opts?.authorize?.(existing);
          return dto;
        },
      ),
    };
    const rest = new Array(12).fill(undefined);
    rest[0] = access;
    rest[9] = source;
    const controller = new (ApplicationsController as unknown as new (
      ...args: unknown[]
    ) => ApplicationsController)(...rest);
    const send = (dto: Record<string, unknown>) =>
      controller.deployFromYaml(
        { user: { userId: 'u1', email: 'ada@example.com' } } as never,
        dto as never,
      );
    return { access, source, send };
  };

  it('asks to deploy the existing one, not to create', async () => {
    const { access, send } = build(EXISTING);
    await send({ clusterId: 'c1' });
    expect(access.assertCanRedeploy).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1' }),
      EXISTING,
    );
    expect(access.assertCanCreate).not.toHaveBeenCalled();
  });

  it('asks to create in the project named when there is none', async () => {
    const { access, send } = build(null);
    await send({ clusterId: 'c1', projectId: 'p-shop' });
    expect(access.assertCanCreate).toHaveBeenCalledWith(expect.anything(), {
      clusterId: 'c1',
      projectId: 'p-shop',
    });
  });

  it.each([
    [true, undefined],
    [false, true],
  ])(
    'with a guest (%s) lets services onto the server of Flui: %s',
    async (guest, allowed) => {
      const { source, send } = build(null, guest);
      await send({ clusterId: 'c1', allowMasterPlacement: true });
      expect(source.deployFromYaml.mock.calls[0][1].allowMasterPlacement).toBe(
        allowed,
      );
    },
  );

  it('pins a guest to their area before looking for anything', async () => {
    const { access, source, send } = build(null, true);
    await send({ clusterId: 'c1', projectId: 'p-other' });
    expect(access.assertCanCreate).toHaveBeenCalledTimes(1);
    expect(source.deployFromYaml.mock.calls[0][1]).not.toHaveProperty(
      'projectId',
    );
  });

  describe('checking a manifest', () => {
    const validate = async (
      dto: Record<string, unknown>,
      existing: unknown,
    ) => {
      const access = {
        assertCan: jest.fn(async () => undefined),
        assertKeyReachesProject: jest.fn(async () => undefined),
        filterReadable: jest.fn(async (_u: unknown, apps: unknown[]) => apps),
      };
      const source = {
        deployFromYaml: async (
          _u: string,
          _d: unknown,
          _e: string,
          opts?: { authorize?: (app: unknown) => Promise<void> },
        ) => opts?.authorize?.(existing),
      };
      const rest = new Array(12).fill(undefined);
      rest[0] = access;
      rest[9] = source;
      const controller = new (ApplicationsController as unknown as new (
        ...args: unknown[]
      ) => ApplicationsController)(...rest);
      await controller.validateManifest(
        { user: { userId: 'u1' } } as never,
        dto as never,
      );
      return access;
    };

    it('asks whether the caller may read the application it finds', async () => {
      const access = await validate({}, EXISTING);
      expect(access.assertCan).toHaveBeenCalledWith(
        expect.anything(),
        'app:read',
        EXISTING,
      );
    });

    it('asks whether the key reaches the project named', async () => {
      const access = await validate({ projectId: 'p-shop' }, null);
      expect(access.assertKeyReachesProject).toHaveBeenCalledWith(
        expect.anything(),
        'p-shop',
      );
    });

    it('asks nothing when a manifest is checked on its own', async () => {
      const access = await validate({}, null);
      expect(access.assertCan).not.toHaveBeenCalled();
      expect(access.assertKeyReachesProject).not.toHaveBeenCalled();
    });
  });
});
