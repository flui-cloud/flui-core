jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import {
  INestApplication,
  RequestMethod,
  Type,
  ValidationPipe,
} from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { asksEveryTime } from '../../action-cycle/action-cycle.core';
import {
  ACTION_CYCLE_KEY,
  ActionCycleDecl,
} from '../../action-cycle/action-cycle.decorator';
import {
  CURRENT_API_KEY_ID,
  RequestWithApiKey,
} from '../../auth/strategies/api-key.strategy';
import { GOES_TO } from '../../action-cycle/copy-target.core';
import { INSTANCE_CEILING_CODE } from '../../auth/utils/credential-ceiling.util';
import { REQUIRED_PERMISSION_KEY } from '../../iam/decorators/require-permission.decorator';
import { PermissionsGuard } from '../../iam/guards/permissions.guard';
import { POLICY_ENGINE } from '../../iam/interfaces/policy-engine.interface';
import { isSandboxAllowed } from '../../sandbox/constants/sandbox-fence';
import { StackInstanceRequestsService } from '../services/stack-instance-requests.service';
import { AUDIT_DATA_ACCESS, AuditableRequest } from '../../audit/audit-request';
import { StackInstanceController } from './stack-instance.controller';
import {
  AGENT_SURFACE_HEADER,
  agentSurfaceHeader,
} from '../../auth/utils/actor-surface';
import { StackInstancesController } from './stack-instances.controller';

const CONFIRMED = { confirm: 'Shop' };
const ID = '11111111-1111-4111-8111-111111111111';

const routesOf = (controller: Type<unknown>) => {
  const base = `/${Reflect.getMetadata(PATH_METADATA, controller)}`;
  return Object.getOwnPropertyNames(controller.prototype).flatMap((name) => {
    const handler = controller.prototype[name];
    const verb = Reflect.getMetadata(METHOD_METADATA, handler);
    if (verb === undefined) return [];
    const path = Reflect.getMetadata(PATH_METADATA, handler) as string;
    return [
      {
        verb: RequestMethod[verb],
        path: path === '/' ? base : `${base}/${path}`,
        permission: Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler),
        cycle: Reflect.getMetadata(ACTION_CYCLE_KEY, handler) as
          | ActionCycleDecl
          | undefined,
      },
    ];
  });
};
const ROUTES = [
  ...routesOf(StackInstancesController),
  ...routesOf(StackInstanceController),
];
const find = (verb: string, ending: string) =>
  ROUTES.find((r) => r.verb === verb && r.path.endsWith(ending));

describe('the routes of temporary instances', () => {
  it('say what they need', () => {
    expect(
      ROUTES.map((r) => [
        `${r.verb} ${r.path.slice('/projects/:projectId'.length)}`,
        r.permission,
      ]),
    ).toEqual([
      ['GET /stacks/:stackId/instances', 'app:read'],
      ['POST /stacks/:stackId/instances/plan', 'app:create'],
      ['POST /stacks/:stackId/instances', 'app:create'],
      ['POST /stacks/:stackId/instances/from-production/plan', 'data:copy'],
      ['POST /stacks/:stackId/instances/from-production', 'data:copy'],
      ['GET /stack-instances/:instanceId', 'app:read'],
      ['PATCH /stack-instances/:instanceId', 'app:deploy'],
      ['POST /stack-instances/:instanceId/retry', 'app:deploy'],
      ['POST /stack-instances/:instanceId/data/recreate', 'app:deploy'],
      ['POST /stack-instances/:instanceId/data/restore', 'app:deploy'],
      ['POST /stack-instances/:instanceId/sleep', 'app:deploy'],
      ['POST /stack-instances/:instanceId/wake', 'app:deploy'],
      [
        'POST /stack-instances/:instanceId/recreate-from-production/plan',
        'data:copy',
      ],
      [
        'POST /stack-instances/:instanceId/recreate-from-production',
        'data:copy',
      ],
      ['GET /stack-instances/:instanceId/removal-preview', 'app:read'],
      ['DELETE /stack-instances/:instanceId', 'app:delete'],
      ['POST /stack-instances/:instanceId/abandon', 'cluster:manage'],
    ]);
  });

  it('have what an agent does confirmed for one project and one stack or instance', () => {
    for (const { verb, path, cycle } of ROUTES) {
      expect([path, cycle?.action]).toEqual([
        path,
        verb === 'GET' ? undefined : `${verb} ${path}`,
      ]);
      if (!cycle) continue;
      expect(cycle.bind).toEqual(
        [...path.matchAll(/:(\w+)/g)].map(([, name]) => name),
      );
      expect(cycle.consequence).toBeTruthy();
    }
  });

  it('let a plan through, and ask every time to give up a removal, vouch for data or copy that of the original', () => {
    for (const { path, cycle } of ROUTES) {
      expect([path, cycle?.dryRun?.(null)]).toEqual([
        path,
        path.endsWith('/plan') ? true : undefined,
      ]);
    }
    expect(
      ROUTES.filter((r) => r.cycle && asksEveryTime(r.cycle.action)).map(
        (r) => r.path,
      ),
    ).toEqual([
      '/projects/:projectId/stacks/:stackId/instances/from-production',
      '/projects/:projectId/stack-instances/:instanceId/recreate-from-production',
      '/projects/:projectId/stack-instances/:instanceId/abandon',
    ]);
    for (const { cycle } of ROUTES.filter((r) =>
      r.path.endsWith('from-production'),
    )) {
      const { asks, consequence } = cycle.everyTime;
      expect(consequence).toContain('as it is');
      expect(asks({ withoutAnonymization: true })).toBe(true);
      expect(asks({ dataKeys: [{ use: 'original' }] })).toBe(true);
      expect(asks({ dataKeys: [{ use: 'reencrypt' }] })).toBe(false);
      expect(asks(undefined)).toBe(false);
      const databases = [{ component: 'cache', use: 'copy' }];
      expect(cycle.clause({ databases })).toBe('copying the data of "cache"');
      expect(cycle.clause({})).toContain('but that of Redis and Valkey');
      const said = cycle.clause({
        databases,
        uncheckedBackups: true,
        [GOES_TO]: { cluster: 'milan', project: 'Shop', isAway: false },
      });
      expect(said).toBe(
        'in project "Shop", on cluster "milan", that of the original, copying the data of "cache", loading a backup even where nobody can tell whether it fits',
      );
    }
    for (const route of [
      find('PATCH', ':instanceId'),
      find('POST', '/retry'),
    ]) {
      const { asks } = route.cycle.everyTime;
      expect(asks({ dataChecked: true })).toBe(true);
      // Refused by its own check afterwards: until then it asks.
      expect(asks({ dataChecked: 'yes' })).toBe(true);
      expect(asks({ dataChecked: false })).toBe(false);
      expect(asks({ versions: [] })).toBe(false);
      expect(asks(undefined)).toBe(false);
    }
  });

  it.each(ROUTES.map((r) => [r.verb, r.path]))(
    'keep %s %s closed to guests',
    (verb, path) => {
      expect(isSandboxAllowed(verb, path, true)).toBe(false);
      expect(isSandboxAllowed(verb, path.replace(/:\w+/g, ID))).toBe(false);
    },
  );
});

describe('a request to them', () => {
  let app: INestApplication;
  let user: object;
  let held: string[];
  const calls: unknown[][] = [];
  let log: string | null = null;
  const read: boolean[] = [];
  const answer =
    (name: string) =>
    (_user: unknown, ...args: unknown[]) => {
      calls.push([name, ...args]);
      return Promise.resolve({ id: ID, data: { steps: [{ log }] } });
    };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [StackInstancesController, StackInstanceController],
      providers: [
        { provide: APP_GUARD, useClass: PermissionsGuard },
        {
          provide: POLICY_ENGINE,
          useValue: {
            check: async (_who: unknown, permission: string) =>
              held.includes(permission),
            resolveAccess: async () => ({
              isAdmin: false,
              globalPermissions: new Set(held),
              scopedGrants: [],
            }),
          },
        },
        {
          provide: StackInstanceRequestsService,
          useValue: Object.fromEntries(
            [
              'list',
              'plan',
              'create',
              'get',
              'update',
              'retry',
              'recreateData',
              'restoreSavedData',
              'sleep',
              'wake',
              'removalPreview',
              'remove',
              'abandon',
              'planWithData',
              'createWithData',
              'planDataAgain',
              'recreateWithData',
            ].map((name) => [name, answer(name)]),
          ),
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    app.use(
      (
        req: { user: object } & AuditableRequest,
        res: { on: (event: string, then: () => void) => void },
        next: () => void,
      ) => {
        req.user = user;
        (req as RequestWithApiKey)[CURRENT_API_KEY_ID] = 'k1';
        res.on('finish', () => read.push(!!req[AUDIT_DATA_ACCESS]));
        next();
      },
    );
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    calls.length = 0;
    user = { userId: 'u1', email: 'u1@example.com', roles: {} };
    held = ['app:read', 'app:create', 'app:deploy', 'app:delete', 'data:copy'];
  });

  const send = async (verb: string, path: string, body?: object) => {
    const http = request(app.getHttpServer());
    const call = http[verb.toLowerCase() as 'post'](path.replace(/:\w+/g, ID));
    const { status, body: said } = await (body ? call.send(body) : call);
    return { status, code: said.code as string | undefined };
  };

  it('is refused without the permission of the route', async () => {
    for (const { verb, path, permission } of ROUTES) {
      held = ROUTES.map((r) => r.permission as string).filter(
        (p) => p !== permission,
      );
      expect([path, (await send(verb, path)).status]).toEqual([path, 403]);
    }
    expect(calls).toEqual([]);
  });

  it('is recorded as a read of data when it tells what a step printed', async () => {
    const one = '/projects/:p/stack-instances/:i';
    const all = [
      ['GET', one],
      ['PATCH', one],
      ['POST', `${one}/retry`],
      ['POST', `${one}/data/recreate`],
      ['POST', `${one}/data/restore`],
    ];
    for (const said of [null, 'altering table']) {
      log = said;
      for (const [verb, path] of all) {
        read.length = 0;
        await send(verb, path);
        expect([verb, path, said, read]).toEqual([verb, path, said, [!!said]]);
      }
    }
    log = null;
  });

  it('says of each component whether its data is copied, in the same words everywhere', async () => {
    const paths = ROUTES.filter((r) => r.path.includes('from-production')).map(
      (r) => r.path,
    );
    const databases = [{ component: 'cache', use: 'copy' }];
    for (const path of paths) {
      calls.length = 0;
      const given = await send('POST', path, { ...CONFIRMED, databases });
      expect([path, given.status < 300]).toEqual([path, true]);
      expect(calls[0]).toContainEqual(expect.objectContaining({ databases }));
      for (const wrong of [
        [{ component: 'cache', use: 'maybe' }],
        [{ use: 'copy' }],
        'cache',
      ]) {
        const { status } = await send('POST', path, {
          ...CONFIRMED,
          databases: wrong,
        });
        expect([path, wrong, status]).toEqual([path, wrong, 400]);
      }
    }
  });

  it('is planned as whoever asks would make it, an agent too', async () => {
    const at = `/projects/${ID}/stacks/${ID}/instances`;
    const agent = { [AGENT_SURFACE_HEADER]: agentSurfaceHeader('mcp') };
    for (const path of [`${at}/plan`, `${at}/from-production/plan`]) {
      for (const [headers, via] of [
        [{}, 'api'],
        [agent, 'mcp'],
      ] as const) {
        calls.length = 0;
        await request(app.getHttpServer()).post(path).set(headers).send({});
        expect([path, calls[0]?.at(-1)]).toEqual([path, via]);
      }
    }
  });

  it('takes null for what is left out', async () => {
    const paths = ROUTES.filter((r) => r.path.includes('from-production')).map(
      (r) => r.path,
    );
    for (const path of paths) {
      calls.length = 0;
      const none = { databases: null, dataKeys: null };
      const { status } = await send('POST', path, { ...CONFIRMED, ...none });
      expect([path, status < 300]).toEqual([path, true]);
      expect(JSON.stringify(calls[0])).not.toContain('null');
    }
  });

  it('is recorded as a read of data when it takes that of the original', async () => {
    const paths = ROUTES.filter((r) => r.path.includes('from-production')).map(
      (r) => r.path,
    );
    expect(paths).toHaveLength(4);
    for (const path of paths) {
      read.length = 0;
      await send('POST', path, CONFIRMED);
      expect([path, read]).toEqual([path, [true]]);
    }
  });

  it('is open to a key limited to temporary instances, except to give up a removal or take data of the original', async () => {
    held.push('cluster:manage');
    user = { ...user, temporaryInstancesOnly: true };
    for (const { verb, path } of ROUTES) {
      const { status, code } = await send(verb, path, CONFIRMED);
      const closed = /\/abandon$|from-production/.test(path);
      expect([path, status < 300, code]).toEqual([
        path,
        !closed,
        closed ? INSTANCE_CEILING_CODE : undefined,
      ]);
    }
  });

  it('reaches the service as it was asked, with its dates read', async () => {
    const [list, create, one] = [
      '/projects/:p/stacks/:s/instances',
      '/projects/:p/stacks/:s/instances',
      '/projects/:p/stack-instances/:i',
    ];
    await send('GET', `${list}?includeRemoved=true`);
    await send('POST', create, {
      originKey: 'job-1',
      expiresAt: '2027-01-01T00:00:00Z',
      via: 'cli',
    });
    await send('POST', create, {});
    await send('POST', `${one}/retry`, { dataChecked: true });
    const keys = [{ component: 'api', name: 'SALT_KEY', use: 'reencrypt' }];
    await send('POST', `${create}/from-production`, {
      ...CONFIRMED,
      dataKeys: keys,
      via: 'cli',
    });
    await send('POST', `${one}/recreate-from-production`, CONFIRMED);
    await send('POST', `${one}/recreate-from-production/plan`);
    expect(calls).toMatchObject([
      ['list', ID, ID, { includeRemoved: true }],
      [
        'create',
        ID,
        ID,
        { originKey: 'job-1', expiresAt: new Date('2027-01-01T00:00:00Z') },
        'cli',
        { keyId: 'k1' },
      ],
      ['create', ID, ID, {}, 'api', { keyId: 'k1' }],
      ['retry', ID, ID, true],
      [
        'createWithData',
        ID,
        ID,
        { ...CONFIRMED, dataKeys: keys },
        { via: 'cli', keyId: 'k1' },
      ],
      ['recreateWithData', ID, ID, CONFIRMED, 'k1'],
      ['planDataAgain', ID, ID, {}],
    ]);
  });

  it.each([
    ['a version of nothing', { versions: [{ component: 'api', from: 'tag' }] }],
    [
      'a source of versions nobody knows',
      { versions: [{ component: 'api', from: 'latest', ref: 'x' }] },
    ],
    [
      'an answer without its value',
      { answers: [{ component: 'api', name: 'KEY', use: 'value' }] },
    ],
    [
      'an address with a password in it',
      {
        dependencyChoices: [{ name: 'db', address: 'postgres://u:pw@db.test' }],
      },
    ],
    ['a date that is none', { expiresAt: 'soon' }],
    ['a surface it cannot claim', { via: 'mcp' }],
    ['a cluster that is not an id', { clusterId: 'prod' }],
  ])('is not taken with %s', async (_what, body) => {
    const { status } = await send(
      'POST',
      '/projects/:p/stacks/:s/instances',
      body,
    );
    expect(status).toBe(400);
    expect(calls).toEqual([]);
  });

  it.each([
    ['without its confirmation', {}],
    ['with a choice nobody knows', { ...CONFIRMED, withoutAnonymization: 'y' }],
    [
      'with a key it is not said what to do with',
      { ...CONFIRMED, dataKeys: [{ component: 'api', name: 'SALT_KEY' }] },
    ],
  ])('copies nothing of the original %s', async (_what, body) => {
    for (const path of [
      '/projects/:p/stacks/:s/instances/from-production',
      '/projects/:p/stack-instances/:i/recreate-from-production',
    ]) {
      expect((await send('POST', path, body)).status).toBe(400);
    }
    expect(calls).toEqual([]);
  });
});
