import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { GatewayAuthzService } from './gateway-authz.service';

describe('GatewayAuthzService.authorizeRoute', () => {
  const route = {
    id: 'cd7b541c-0000-4000-8000-000000000001',
    fqdn: 'whoami.example.com',
    serviceName: 'whoami',
    gatewayConfig: { auth: { sso: true } },
    application: { slug: 'whoami' },
  };
  const apiRoute = {
    id: 'aaaaaaaa-0000-4000-8000-000000000002',
    fqdn: 'api.example.com',
    gatewayConfig: null,
  };

  function build() {
    const findOne = jest.fn(
      async ({ where }: { where: Record<string, string> }) =>
        [route, apiRoute].find((r) =>
          where.id ? r.id === where.id : r.fqdn === where.fqdn,
        ) ?? null,
    );
    const service = new GatewayAuthzService(
      { findOne } as never,
      { check: jest.fn().mockResolvedValue(true) } as never,
      {} as never,
    );
    return { service, findOne };
  }

  const user = { userId: 'u1', isAdmin: true } as never;

  it('resolves the route from its id, whatever host the check arrived with', async () => {
    const { service } = build();
    await expect(service.authorizeRoute(user, route.id)).resolves.toMatchObject(
      {
        appSlug: 'whoami',
      },
    );
  });

  it('shows why the host-based check denied everyone: a rewritten host names the API route', async () => {
    const { service } = build();
    await expect(
      service.authorize(user, 'api.example.com'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses an unknown route id', async () => {
    const { service } = build();
    await expect(
      service.authorizeRoute(user, 'bbbbbbbb-0000-4000-8000-000000000003'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  describe('of a temporary instance', () => {
    const preview = {
      id: 'eeeeeeee-0000-4000-8000-000000000005',
      fqdn: 'shop-1a2b3c4d.lab.example.com',
      gatewayConfig: { auth: { sso: true } } as object,
      application: { slug: 'shop-c0d3x1', stackInstanceId: 'i-1' },
    };
    const make = (may: string[], gatewayConfig = preview.gatewayConfig) => {
      const can = jest.fn(async (_u: unknown, action: string) =>
        may.includes(action),
      );
      const check = jest.fn().mockResolvedValue(true);
      const service = new GatewayAuthzService(
        {
          findOne: jest.fn(async () => ({ ...preview, gatewayConfig })),
        } as never,
        { check } as never,
        { can } as never,
      );
      return { service, can, check };
    };
    const person = { userId: 'u2', isAdmin: false, roles: {} } as never;

    it('lets in whoever may read it in its project, and nobody who only signed in', async () => {
      const allowed = make(['app:read']);
      await expect(
        allowed.service.authorizeRoute(person, preview.id),
      ).resolves.toMatchObject({ appSlug: 'shop-c0d3x1' });
      expect(allowed.can).toHaveBeenCalledWith(
        person,
        'app:read',
        preview.application,
      );
      expect(allowed.check).not.toHaveBeenCalled();
      await expect(
        make([]).service.authorizeRoute(person, preview.id),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('keeps a stricter role of the original', async () => {
      const operators = { auth: { sso: true, minRole: 'operator' } };
      await expect(
        make(['app:read'], operators).service.authorizeRoute(
          person,
          preview.id,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('a key an administrator made, with limits', () => {
    const apps = {
      permanent: { id: 'a1', projectId: 'p1', slug: 'shop' },
      'temporary instance': {
        id: 'a1',
        projectId: 'p1',
        slug: 'shop-c0d3x1',
        stackInstanceId: 'i-1',
      },
      internal: { id: 'a1', projectId: 'p1', slug: 'db', exposure: 'internal' },
    };
    const open = (
      which: keyof typeof apps,
      key: object,
      minRole = 'viewer',
    ) => {
      const service = new GatewayAuthzService(
        {
          findOne: async () => ({
            id: route.id,
            fqdn: 'shop.example.com',
            endpointType: which === 'internal' ? 'internal' : 'public',
            gatewayConfig: { auth: { sso: true, minRole } },
            application: apps[which],
          }),
        } as never,
        { check: async () => true } as never,
        { can: async () => true } as never,
      );
      return service
        .authorizeRoute(
          { userId: 'u1', isAdmin: true, roles: {}, ...key } as never,
          route.id,
        )
        .then(
          () => 'in',
          (e: ForbiddenException) => (e.getResponse() as { code: string }).code,
        );
    };

    describe.each(Object.keys(apps) as Array<keyof typeof apps>)(
      'on an application that is %s',
      (which) => {
        it('opens what its limits name, as the administrator does without any', async () => {
          expect(await open(which, {})).toBe('in');
          expect(await open(which, {}, 'maintainer')).toBe('in');
          expect(await open(which, { projectIds: ['p1'] })).toBe('in');
          expect(await open(which, { applicationIds: ['a1'] })).toBe('in');
          expect(await open(which, { scopes: ['mcp:app:read'] })).toBe('in');
        });

        it('opens nothing else', async () => {
          const outside = 'CREDENTIAL_APPLICATION_CEILING';
          expect(await open(which, { projectIds: ['p2'] })).toBe(outside);
          expect(await open(which, { applicationIds: ['a2'] })).toBe(outside);
          expect(await open(which, { scopes: ['mcp:unknown'] })).toBe(
            'CREDENTIAL_SCOPE_CEILING',
          );
        });
      },
    );

    it('needs the permission of the role the route asks for', async () => {
      const reads = { scopes: ['mcp:app:read'] };
      expect(await open('permanent', reads, 'operator')).toBe(
        'CREDENTIAL_SCOPE_CEILING',
      );
      expect(await open('temporary instance', reads, 'operator')).toBe(
        'CREDENTIAL_SCOPE_CEILING',
      );
    });
  });

  describe('internal app', () => {
    const internal = {
      id: 'dddddddd-0000-4000-8000-000000000004',
      fqdn: 'pgweb.internal.example.com',
      serviceName: 'pgweb',
      endpointType: 'internal',
      clusterId: 'c1',
      gatewayConfig: null,
      application: { slug: 'pgweb', exposure: 'internal' },
    };
    const make = (allowed: boolean, app = internal.application) => {
      const check = jest.fn().mockResolvedValue(allowed);
      const service = new GatewayAuthzService(
        {
          findOne: jest.fn(async () => ({ ...internal, application: app })),
        } as never,
        { check } as never,
        {} as never,
      );
      return { service, check };
    };
    const person = { userId: 'u2', isAdmin: false, roles: {} } as never;

    it('lets through a person who may read the app, asked on every request', async () => {
      const { service, check } = make(true);
      await expect(
        service.authorizeRoute(person, internal.id),
      ).resolves.toMatchObject({ appSlug: 'pgweb' });
      expect(check).toHaveBeenCalledWith(
        expect.anything(),
        'app:read',
        expect.objectContaining({ slug: 'pgweb' }),
      );
    });

    it('refuses a signed-in person without access to that app', async () => {
      const { service } = make(false);
      await expect(
        service.authorizeRoute(person, internal.id),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses once the app is no longer internal', async () => {
      const { service } = make(true, { slug: 'pgweb', exposure: 'public' });
      await expect(
        service.authorizeRoute(person, internal.id),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  it('lets an agent in only while no data of the original is there as it is', async () => {
    const originalIn = jest.fn(async (_: string) => ({ keepsKeysAway: false }));
    const findOne = jest.fn(
      async (_: unknown): Promise<unknown> => ({ application: { id: 'a1' } }),
    );
    const service = new GatewayAuthzService(
      { findOne } as never,
      {} as never,
      { originalIn } as never,
    );
    await service.refuseAgent('e1');
    originalIn.mockResolvedValue({ keepsKeysAway: true });
    await expect(service.refuseAgent('e1')).rejects.toThrow('A person can');
    expect(originalIn).toHaveBeenLastCalledWith('a1');
    findOne.mockResolvedValue(null);
    await service.refuseAgent('gone');
  });
});
