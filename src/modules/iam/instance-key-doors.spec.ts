jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({}));

import {
  APP_ACTION_KEY,
  AppAccessGuard,
} from '../applications/guards/app-access.guard';
import { AppOwnershipGuard } from '../database-console/guards/app-ownership.guard';
import { ApplicationEventsGateway } from '../applications/gateway/application-events.gateway';
import { AppEndpointController } from '../dns/controllers/app-endpoint.controller';
import { CatalogController } from '../catalog/controllers/catalog.controller';
import { GatewayAuthzService } from '../authz/services/gateway-authz.service';
import { TerminalTargetResolver } from '../terminal/services/terminal-target.resolver';
import { AppBuildsController } from '../app-builds/app-builds.controller';
import { BuildAccessService } from '../app-builds/services/build-access.service';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import { ApiKeysController } from '../auth/controllers/api-keys.controller';
import { AuthzController } from '../authz/controllers/authz.controller';
import { InternalAppAuthzService } from '../authz/services/internal-app-authz.service';
import { INSTANCE_KEY_ROUTES } from './constants/instance-key-routes';
import { collectRoutes } from './testing/route-census';
import { mayActOnBuild } from '../app-builds/helpers/build-ownership.helper';
import {
  carriesAdminReach,
  INSTANCE_CEILING_CODE,
} from '../auth/utils/credential-ceiling.util';
import { DATA_DOOR_KEY } from './decorators/data-door.decorator';
import { IAM_PERMISSION } from './constants/iam-permissions';

/**
 * The doors that decide about one application after the global guard let the
 * route through. The key is an administrator's, whom every door lets in unless
 * it asks about the limit first.
 */
const ADMIN = { userId: 'u', email: 'u@acme.com', roles: {}, isAdmin: true };
const KEY = { ...ADMIN, temporaryInstancesOnly: true } as never;

const row = (id: string, stackInstanceId: string | null) => ({
  id,
  slug: id,
  projectId: 'p',
  clusterId: 'c',
  stackInstanceId,
});
const PEOPLE = 'aaaaaaaa-1111-4111-8111-111111111111';
const WITH_A_KEY = 'bbbbbbbb-2222-4222-8222-222222222222';
const APPS: Record<string, ReturnType<typeof row>> = {
  permanent: row('permanent', null),
  temporary: row('temporary', 'i-1'),
  [PEOPLE]: row(PEOPLE, 'i-2'),
  [WITH_A_KEY]: row(WITH_A_KEY, 'i-3'),
};
const COPIED = { state: 'ready', databases: ['db'], copied: ['db'] };
/** What is known of the instances: empty, with the people of the original in it, with a key of it. */
const INSTANCES: Record<string, object> = {
  'i-1': { state: 'ready', data: { runs: [] } },
  'i-2': {
    state: 'ready',
    realData: { generation: 1 },
    data: { runs: [], renewed: 1, real: { ...COPIED, checked: {} } },
  },
  'i-3': {
    state: 'ready',
    realData: { generation: 1, carriesKeys: true },
    data: {
      runs: [],
      renewed: 1,
      real: { ...COPIED, checked: { db: [{ component: 'api', step: 'a' }] } },
    },
  },
};
const HELD = [PEOPLE, WITH_A_KEY];
const find = async (id: string) => APPS[id] ?? null;
const apps = { findById: find, findByIdLite: find };
const yes = {
  can: async () => true,
  assertCan: async () => undefined,
  assertKeyMay: async () => undefined,
  check: async () => true,
};

const everything = {
  resolveAccess: async () => ({ isAdmin: true }),
  can: () => true,
  check: async () => true,
} as never;
const access = new ApplicationAccessService(
  everything,
  {
    findOne: async () => null,
    manager: {
      findOne: async (
        entity: { name: string },
        { where: { id } }: { where: { id: string } },
      ) =>
        entity.name === 'StackInstanceEntity'
          ? (INSTANCES[id] ?? null)
          : (APPS[id] ?? null),
    },
  } as never,
  { findOne: async () => null } as never,
  {} as never,
);

const context = (id: string, method: string, user: unknown = KEY) =>
  ({
    switchToHttp: () => ({
      getRequest: () => ({ params: { id }, user, method }),
    }),
    getHandler: () => undefined,
    getClass: () => undefined,
  }) as never;

const outcome = (work: Promise<unknown>) =>
  work.then(
    () => 'open',
    (e: { response?: { code?: string } }) => e.response?.code ?? String(e),
  );

describe('an application named in the path', () => {
  const guard = (metadata: Record<string, unknown> = {}) =>
    new AppAccessGuard(
      { getAllAndOverride: (key: string) => metadata[key] } as never,
      apps as never,
      yes as never,
    );

  it('is changed only inside an instance', async () => {
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      const at = (id: string, user?: unknown) =>
        outcome(guard().canActivate(context(id, method, user)));
      expect(await at('permanent')).toBe(INSTANCE_CEILING_CODE);
      expect(await at('temporary')).toBe('open');
      expect(await at('permanent', ADMIN)).toBe('open');
    }
  });

  it('is read, but not its data', async () => {
    const plain = guard();
    const data = guard({ [DATA_DOOR_KEY]: true });
    const read = (g: AppAccessGuard, id: string) =>
      outcome(g.canActivate(context(id, 'GET')));
    expect(await read(plain, 'permanent')).toBe('open');
    expect(await read(data, 'permanent')).toBe(INSTANCE_CEILING_CODE);
    expect(await read(data, 'temporary')).toBe('open');
  });

  it('opens its console only inside an instance, reading included', async () => {
    const consoles = new AppOwnershipGuard(
      apps as never,
      { resolveAccess: async () => ({ isSandbox: false }) } as never,
      yes as never,
      { getAllAndOverride: () => undefined } as never,
    );
    for (const method of ['GET', 'POST']) {
      const at = (id: string, user?: unknown) =>
        outcome(consoles.canActivate(context(id, method, user)));
      expect(await at('permanent')).toBe(INSTANCE_CEILING_CODE);
      expect(await at('temporary')).toBe('open');
      expect(await at('permanent', ADMIN)).toBe('open');
    }
  });
});

/**
 * Every route the key may use on an application, tried where the data of the
 * original is, or a key of it: the key may still read how it is and take it away.
 */
describe('an application that holds something of the original', () => {
  const routes = new Map(
    collectRoutes().map((r) => [`${r.method} ${r.path}`, r]),
  );
  const named = Object.keys(INSTANCE_KEY_ROUTES).filter(
    (r) => INSTANCE_KEY_ROUTES[r] === 'application',
  );

  /** They say what a change would need, and take an application away. */
  const LEFT = [
    'POST /applications/:appId/resources/consequence',
    'DELETE /applications/:id',
    'DELETE /applications/:id/install',
  ];

  it.each(named)('%s', async (route) => {
    const { guards, method, appAction } = routes.get(route);
    const reflector = {
      getAllAndOverride: (key: string) =>
        key === APP_ACTION_KEY && appAction
          ? IAM_PERMISSION[appAction.split('.')[1] as never]
          : undefined,
    } as never;
    const guard = guards.includes('AppAccessGuard')
      ? new AppAccessGuard(reflector, apps as never, access)
      : new AppOwnershipGuard(
          apps as never,
          { resolveAccess: async () => ({ isSandbox: false }) } as never,
          access,
          reflector,
        );
    expect(guards.join()).toMatch(/AppAccessGuard|AppOwnershipGuard/);
    const at = (id: string, user?: unknown) =>
      guard.canActivate(context(id, method, user)).then(
        () => 'open',
        (e: { getStatus?: () => number }) => e.getStatus?.() ?? String(e),
      );
    expect(await at('temporary')).toBe('open');
    const stays = LEFT.includes(route);
    for (const id of HELD) {
      expect(await at(id)).toBe(stays ? 'open' : 403);
      expect(await at(id, ADMIN)).toBe('open');
    }
  });

  // The routes of an instance itself are tried where its data is, in `real-data.spec.ts`.
  it('is not what the other routes change', () => {
    expect(
      Object.keys(INSTANCE_KEY_ROUTES).filter(
        (r) =>
          INSTANCE_KEY_ROUTES[r] === 'nothing' &&
          !r.includes('/stack-instances/:instanceId'),
      ),
    ).toEqual([
      'POST /applications/manifest/validate',
      'POST /catalog/validate',
      'POST /catalog/:slug/capacity-preview',
      'POST /mcp',
      'POST /auth/agent-skill/check-in',
      'POST /projects/:projectId/stacks/:stackId/instances/plan',
      'POST /projects/:projectId/stacks/:stackId/instances',
    ]);
  });

  it('is still read, but not what it holds', async () => {
    const read = (door: boolean, id: string) =>
      new AppAccessGuard(
        {
          getAllAndOverride: (key: string) =>
            (key === DATA_DOOR_KEY && door) || undefined,
        } as never,
        apps as never,
        access,
      )
        .canActivate(context(id, 'GET'))
        .then(
          () => 'open',
          (e: { getStatus: () => number }) => e.getStatus(),
        );
    for (const id of HELD) {
      expect(await read(false, id)).toBe('open');
      expect(await read(true, id)).toBe(403);
    }
  });
});

describe('what is found by another id', () => {
  it('a build of no application is not touched', async () => {
    const act = (user: never) =>
      mayActOnBuild({ applicationId: null }, user, IAM_PERMISSION.APP_WRITE, {
        application: async () => null,
        canOnApplication: async () => true,
        operation: async () => null,
        policy: { resolveSectionAccess: async () => [] } as never,
      });
    expect(await act(KEY)).toBe(false);
    expect(await act(ADMIN as never)).toBe(true);
  });

  it('an address left by a removed application is not touched', async () => {
    const controller = new AppEndpointController(
      {
        getEndpoint: async () => ({
          id: 'e',
          applicationId: 'gone',
          fqdn: 'x',
        }),
        deleteEndpoint: async () => undefined,
      } as never,
      {} as never,
      {} as never,
      yes as never,
      apps as never,
      {} as never,
    );
    const may = (user: unknown) =>
      outcome(
        (
          controller as unknown as {
            assertMayChangeEndpoint(id: string, u: unknown): Promise<void>;
          }
        ).assertMayChangeEndpoint('e', user),
      );
    expect(await may(KEY)).toBe(INSTANCE_CEILING_CODE);
    expect(await may(ADMIN)).toBe('open');
  });

  it('a catalog install is removed only inside an instance', async () => {
    const may = (stackInstanceId: string | null, user: unknown) => {
      const controller = new CatalogController(
        {} as never,
        {} as never,
        {} as never,
        {
          findById: async () => ({ id: 'n', slug: 'redis', stackInstanceId }),
        } as never,
        {} as never,
        yes as never,
        { findByCatalogInstall: async () => [] } as never,
      );
      return outcome(
        (
          controller as unknown as {
            assertMayUninstall(id: string, u: unknown): Promise<void>;
          }
        ).assertMayUninstall('n', user),
      );
    };
    expect(await may(null, KEY)).toBe(INSTANCE_CEILING_CODE);
    expect(await may('i-1', KEY)).toBe('open');
    expect(await may(null, ADMIN)).toBe('open');
  });

  it('an address answers only for an application of an instance', async () => {
    const open = (application: object, user: unknown) =>
      outcome(
        new GatewayAuthzService(
          {
            findOne: async () => ({
              id: 'e',
              fqdn: 'x.example.com',
              gatewayConfig: { auth: { sso: true } },
              application,
            }),
          } as never,
          yes as never,
          access,
        ).authorizeRoute(user as never, 'e'),
      );
    expect(await open(APPS.permanent, KEY)).toBe(INSTANCE_CEILING_CODE);
    expect(await open(APPS.temporary, KEY)).toBe('open');
    expect(await open(APPS.permanent, ADMIN)).toBe('open');
    for (const id of HELD) {
      expect(await open(APPS[id], KEY)).toContain('A person has to ask');
      expect(await open(APPS[id], ADMIN)).toBe('open');
    }
  });
});

describe('what is not a request', () => {
  it('a socket asks about the application instead of trusting an administrator', async () => {
    expect(carriesAdminReach(ADMIN)).toBe(true);
    for (const limit of [
      { temporaryInstancesOnly: true },
      { projectIds: ['p'] },
      { applicationIds: ['permanent'] },
    ]) {
      expect(carriesAdminReach({ ...ADMIN, ...limit })).toBe(false);
    }

    const asked: unknown[] = [];
    const gateway = new ApplicationEventsGateway(
      {} as never,
      { findOne: async () => APPS.permanent } as never,
      {
        can: async (_u: unknown, action: string) => {
          asked.push(action);
          return action === IAM_PERMISSION.APP_READ;
        },
        originalIn: async () => ({}),
      } as never,
      {} as never,
      {} as never,
      { resolveAccess: async () => ({ isSandbox: false }) } as never,
    );
    const joined: string[] = [];
    await gateway.handleSubscribe({ appId: 'permanent' }, {
      id: 's',
      data: { user: KEY },
      join: (room: string) => joined.push(room),
      emit: () => undefined,
    } as never);
    expect(asked).toContain(IAM_PERMISSION.DATA_ACCESS);
    expect(joined).toEqual(['application:permanent']);
  });

  it('a terminal is never opened', async () => {
    const node = {
      id: 'n',
      clusterId: 'c',
      serverId: 's',
      ipAddress: '1.2.3.4',
    };
    const terminal = new TerminalTargetResolver(
      { findOne: async () => node } as never,
      { findOne: async () => ({ id: 'c', name: 'c' }) } as never,
      { findOne: async () => ({ id: 's', ipAddress: '1.2.3.4' }) } as never,
      yes as never,
    );
    expect(await terminal.resolve(KEY, 's')).toBeNull();
    expect(await terminal.resolve(ADMIN as never, 's')).not.toBeNull();
  });
});

/**
 * The routes whose guards do not know the application: the handler itself is
 * called, by the name the route has in the source, for something permanent and
 * for the same thing in an instance.
 */
describe('a handler that asks for itself', () => {
  const policy = everything;
  const req = { user: KEY, headers: {} as Record<string, string> };

  type Attempt = (app: string, acted: jest.Mock) => [object, unknown[]];
  const builds: Attempt = (app, acted) => [
    new AppBuildsController(
      { cancelBuild: acted, refreshBuildFromProvider: acted } as never,
      {} as never,
      new BuildAccessService(
        { findOne: async () => ({ id: 'b', applicationId: app }) } as never,
        { findOne: async () => APPS[app] } as never,
        {} as never,
        access,
        policy,
      ),
    ),
    ['b', req],
  ];
  const endpoints =
    (...args: unknown[]): Attempt =>
    (app, acted) => [
      new AppEndpointController(
        {
          getEndpoint: async () => ({ id: 'e', applicationId: app, fqdn: 'x' }),
          createEndpoint: async () => acted() ?? { id: 'e' },
          updateEndpoint: acted,
          deleteEndpoint: acted,
          toResponseDto: () => ({}),
        } as never,
        {
          deleteEndpointResources: async () => undefined,
          reconcile: async () => ({}),
          syncEndpoint: acted,
        } as never,
        {} as never,
        access,
        apps as never,
        {} as never,
      ),
      [...args.map((a) => (a === 'BODY' ? { applicationId: app } : a)), req],
    ];
  const authz =
    (...before: unknown[]): Attempt =>
    (app, acted) => {
      const endpoint = {
        id: 'e',
        fqdn: 'x.example.com',
        gatewayConfig: { auth: { sso: true } },
        application: APPS[app],
      };
      const res = {
        setHeader: acted,
        status: () => ({ end: () => undefined }),
      };
      const headers = {
        'x-forwarded-host': `${app}.internal.example.com`,
        authorization: 'Bearer flui_k',
      };
      return [
        new AuthzController(
          new InternalAppAuthzService(
            {
              findBySlug: async () => ({ ...APPS[app], exposure: 'internal' }),
            } as never,
            access,
          ),
          new GatewayAuthzService(
            { findOne: async () => endpoint } as never,
            policy,
            access,
          ),
          { emit: () => undefined } as never,
          {} as never,
          { visited: async () => 'open' } as never,
        ),
        [{ ...req, headers }, res, ...before],
      ];
    };

  const HANDLERS: Record<string, Attempt> = {
    'POST /applications/builds/:buildId/cancel': builds,
    'POST /applications/builds/:buildId/refresh': builds,
    'POST /clusters/:clusterId/endpoints': endpoints('c', 'BODY'),
    'PUT /endpoints/:id': endpoints('e', {}),
    'DELETE /endpoints/:id': endpoints('e'),
    'POST /endpoints/:id/reconcile': endpoints('e'),
    'DELETE /catalog/installs/:id': (app, acted) => {
      const install = {
        id: 'n',
        slug: 'redis',
        stackInstanceId: APPS[app].stackInstanceId,
      };
      const controller = new CatalogController(
        {} as never,
        {
          uninstall: async () => acted() ?? { install, operation: {} },
        } as never,
        {} as never,
        { findById: async () => install } as never,
        {} as never,
        access,
        { findByCatalogInstall: async () => [APPS[app]] } as never,
      );
      Object.assign(controller, { toResponse: async () => ({}) });
      return [controller, ['n', req]];
    },
    'POST /auth/api-keys': (app, acted) => [
      new ApiKeysController(
        {
          generateApiKey: async () => acted() ?? { entity: {}, plaintext: 'x' },
        } as never,
        policy,
        {} as never,
      ),
      [
        req,
        {
          name: 'n',
          unscoped: true,
          temporaryInstancesOnly: app === 'temporary',
        },
      ],
    ],
    'DELETE /auth/api-keys/:id': (app, acted) => [
      new ApiKeysController(
        {
          findOwned: async () => ({
            temporaryInstancesOnly: app === 'temporary',
          }),
          revokeById: async () => acted() ?? true,
        } as never,
        policy,
        {} as never,
      ),
      ['k', req],
    ],
    'ALL /authz/gateway': authz('x.example.com'),
    'ALL /authz/gateway/:endpointId': authz('e'),
    'POST /authz/gateway/:endpointId/decide': (app, acted) => {
      const [controller, [request]] = authz()(app, acted);
      return [controller, [request, 'e', {}]];
    },
    'ALL /authz/internal-app': authz('10.0.0.1'),
  };

  /** Open to the key, and then refused to everybody: the addresses of an instance are Flui's. */
  const FLUIS_OWN = ['PUT /endpoints/:id', 'DELETE /endpoints/:id'];

  /** One takes an application away, the others make and take away a key with the same limits. */
  const TOUCHES_NOTHING_THERE = [
    'DELETE /catalog/installs/:id',
    'POST /auth/api-keys',
    'DELETE /auth/api-keys/:id',
  ];

  const previous = process.env.AUTH_MODE;
  beforeAll(() => {
    process.env.AUTH_MODE = 'oidc';
  });
  afterAll(() => {
    process.env.AUTH_MODE = previous;
  });

  it('is here for every route that says so', () => {
    expect(Object.keys(HANDLERS).sort()).toEqual(
      Object.keys(INSTANCE_KEY_ROUTES)
        .filter((r) => INSTANCE_KEY_ROUTES[r] === 'handler')
        .sort(),
    );
  });

  const routes = new Map(
    collectRoutes().map((r) => [`${r.method} ${r.path}`, r.handler]),
  );
  it.each(Object.keys(HANDLERS))('%s', async (route) => {
    const attempt = async (app: string) => {
      const acted = jest.fn();
      const [controller, args] = HANDLERS[route](app, acted);
      const handler = routes.get(route) as string;
      const status = await (
        controller as Record<string, (...a: unknown[]) => Promise<unknown>>
      )
        [handler](...args)
        .then(
          (answer) => (answer as { status?: number })?.status ?? 200,
          (e: { getStatus?: () => number }) => e.getStatus?.() ?? String(e),
        );
      return { status, acted: acted.mock.calls.length > 0 };
    };
    expect(await attempt('permanent')).toEqual({ status: 403, acted: false });
    const inside = await attempt('temporary');
    if (FLUIS_OWN.includes(route)) {
      expect(inside).toEqual({ status: 409, acted: false });
      return;
    }
    expect(inside.status).toBe(200);
    if (!route.endsWith('/decide')) expect(inside.acted).toBe(true);
    if (TOUCHES_NOTHING_THERE.includes(route)) return;
    for (const app of HELD) {
      expect(await attempt(app)).toEqual({ status: 403, acted: false });
    }
  });
});
