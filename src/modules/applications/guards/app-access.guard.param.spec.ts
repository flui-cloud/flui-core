jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ConflictException, ForbiddenException } from '@nestjs/common';
import { DATA_DOOR_KEY } from '../../iam/decorators/data-door.decorator';
import { AppAccessGuard } from './app-access.guard';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IdentityRole } from '../../auth/entities/user.entity';

/**
 * The guard allows any route where it cannot find an application id, on the
 * grounds that such a route is a list or a create and its handler enforces.
 * That default makes a spelling mismatch invisible: a route saying `:appId`
 * while the guard read only `:id` was decorated, looked protected, and let
 * everyone through. These tests pin the parameter names it must recognise.
 */
describe('AppAccessGuard parameter resolution', () => {
  const user: AuthenticatedUser = {
    userId: 'user-a',
    email: 'a@example.com',
    roles: {},
    role: IdentityRole.USER,
    isAdmin: false,
  };

  const build = () => {
    const asked: string[] = [];
    const apps = {
      findByIdLite: async (id: string) => {
        asked.push(id);
        return { id, userId: 'someone-else' };
      },
    };
    const access = {
      assertCan: async () => {
        throw new ForbiddenException('denied');
      },
    };
    const reflector = { getAllAndOverride: () => undefined };
    return {
      asked,
      guard: new AppAccessGuard(
        reflector as never,
        apps as never,
        access as never,
      ),
    };
  };

  const contextFor = (params: Record<string, string>) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ user, params, method: 'GET' }),
      }),
      getHandler: () => undefined,
      getClass: () => undefined,
    }) as never;

  it('resolves the application from :id', async () => {
    const { guard, asked } = build();
    await expect(
      guard.canActivate(contextFor({ id: 'app-1' })),
    ).rejects.toThrow(ForbiddenException);
    expect(asked).toEqual(['app-1']);
  });

  it('resolves it from :appId too', async () => {
    const { guard, asked } = build();
    await expect(
      guard.canActivate(contextFor({ appId: 'app-2' })),
    ).rejects.toThrow(ForbiddenException);
    expect(asked).toEqual(['app-2']);
  });

  it('resolves it from :applicationId too', async () => {
    const { guard, asked } = build();
    await expect(
      guard.canActivate(contextFor({ applicationId: 'app-3' })),
    ).rejects.toThrow(ForbiddenException);
    expect(asked).toEqual(['app-3']);
  });

  /**
   * The order changed, and the reason is a route rather than a preference.
   * Every path that spells the application `:appId` or `:applicationId` — all
   * seven of them, checked against the route table — nests its sub-resource
   * under `:id`: on `applications/:applicationId/crash-diagnoses/:id`, `:id` is
   * the diagnosis. Reading `id` first there would load the wrong row and answer
   * 404 to a caller who is entitled to the route. No route behind this guard
   * carries `:appId` or `:applicationId` meaning anything but the application.
   */
  it('prefers the explicit spelling when a sub-resource occupies :id', async () => {
    const { guard, asked } = build();
    await expect(
      guard.canActivate(contextFor({ applicationId: 'app-1', id: 'diag-9' })),
    ).rejects.toThrow(ForbiddenException);
    expect(asked).toEqual(['app-1']);

    const second = build();
    await expect(
      second.guard.canActivate(contextFor({ appId: 'app-2', id: 'sub-9' })),
    ).rejects.toThrow(ForbiddenException);
    expect(second.asked).toEqual(['app-2']);
  });

  it('still falls through on a route with no application in its path', async () => {
    const { guard, asked } = build();
    await expect(
      guard.canActivate(contextFor({ clusterId: 'c1' })),
    ).resolves.toBe(true);
    expect(asked).toEqual([]);
  });
});

describe('AppAccessGuard in front of an application that sleeps', () => {
  const APP = '3f0c5a52-0000-4000-8000-000000000001';
  const ask = async (method: string, id = APP, refused = false) => {
    const asked: string[] = [];
    const guard = new AppAccessGuard(
      { getAllAndOverride: () => undefined } as never,
      { findByIdLite: async () => ({ id }) } as never,
      {
        assertCan: async () => {
          if (refused) throw new ForbiddenException('denied');
        },
        assertAwake: async (appId: string) => {
          asked.push(appId);
          throw new ConflictException('asleep');
        },
      } as never,
    );
    const said = await guard
      .canActivate({
        switchToHttp: () => ({
          getRequest: () => ({
            user: { userId: 'u', roles: {} },
            params: { id },
            method,
          }),
        }),
        getHandler: () => undefined,
        getClass: () => undefined,
      } as never)
      .catch((error: { status: number }) => error.status);
    return { said, asked };
  };

  it.each(['POST', 'PUT', 'PATCH'])(
    'refuses %s until it is woken',
    async (verb) => {
      expect(await ask(verb)).toEqual({ said: 409, asked: [APP] });
    },
  );

  it.each(['GET', 'HEAD', 'DELETE'])('lets %s through', async (verb) => {
    expect(await ask(verb)).toEqual({ said: true, asked: [] });
  });

  it('says nothing about it to who may not touch it', async () => {
    expect(await ask('POST', APP, true)).toEqual({ said: 403, asked: [] });
  });

  it('looks for no application under a name that is not an id', async () => {
    expect(await ask('POST', 'web')).toEqual({ said: true, asked: [] });
  });
});

describe('AppAccessGuard in front of the data of an application', () => {
  const APP = '3f0c5a52-0000-4000-8000-000000000001';
  const read = (door: boolean, user: object) =>
    new AppAccessGuard(
      {
        getAllAndOverride: (key: string) =>
          key === DATA_DOOR_KEY ? door : undefined,
      } as never,
      { findByIdLite: async () => ({ id: APP }) } as never,
      {
        assertCan: async () => undefined,
        assertDataOpen: async () => {
          throw new ConflictException('not ready');
        },
      } as never,
    )
      .canActivate({
        switchToHttp: () => ({
          getRequest: () => ({ user, params: { id: APP }, method: 'GET' }),
        }),
        getHandler: () => undefined,
        getClass: () => undefined,
      } as never)
      .catch((error: { status: number }) => error.status);

  it.each([[{ userId: 'u' }], [{ userId: 'u', isAdmin: true }]])(
    'asks whether it may be read now, of %o too',
    async (user) => {
      expect(await read(true, user)).toBe(409);
      expect(await read(false, user)).toBe(true);
    },
  );
});
