jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import {
  INestApplication,
  RequestMethod,
  ValidationPipe,
} from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import {
  ACTION_CYCLE_KEY,
  ActionCycleDecl,
} from '../../action-cycle/action-cycle.decorator';
import { INSTANCE_CEILING_CODE } from '../../auth/utils/credential-ceiling.util';
import { REQUIRED_PERMISSION_KEY } from '../../iam/decorators/require-permission.decorator';
import { PermissionsGuard } from '../../iam/guards/permissions.guard';
import { POLICY_ENGINE } from '../../iam/interfaces/policy-engine.interface';
import { isSandboxAllowed } from '../../sandbox/constants/sandbox-fence';
import { StackPreviewSettingsService } from '../previews/stack-preview-settings.service';
import { StackPreviewsController } from './stack-previews.controller';

const ID = '11111111-1111-4111-8111-111111111111';
const BASE = '/projects/:projectId/stacks/:stackId/previews';
const at = (path: string) => path.replace(/:\w+/g, ID);

const ROUTES = Object.getOwnPropertyNames(StackPreviewsController.prototype)
  .map((name) => (StackPreviewsController.prototype as any)[name])
  .filter((h) => Reflect.hasMetadata(METHOD_METADATA, h))
  .map((h) => {
    const path = Reflect.getMetadata(PATH_METADATA, h) as string;
    return {
      verb: RequestMethod[Reflect.getMetadata(METHOD_METADATA, h)],
      path: path === '/' ? BASE : `${BASE}/${path}`,
      permission: Reflect.getMetadata(REQUIRED_PERMISSION_KEY, h) as string,
      cycle: Reflect.getMetadata(ACTION_CYCLE_KEY, h) as
        | ActionCycleDecl
        | undefined,
    };
  });

describe('the routes of the previews of a stack', () => {
  it('say what they need, and what an agent confirms', () => {
    expect(
      ROUTES.map((r) => [`${r.verb} ${r.path}`, r.permission, r.cycle?.action]),
    ).toEqual([
      [`GET ${BASE}`, 'app:read', undefined],
      [`POST ${BASE}/plan`, 'app:write', `POST ${BASE}/plan`],
      [`PUT ${BASE}`, 'app:write', `PUT ${BASE}`],
      [
        `POST ${BASE}/pull-requests`,
        'app:create',
        `POST ${BASE}/pull-requests`,
      ],
    ]);
    for (const { cycle } of ROUTES.filter((r) => r.cycle)) {
      expect(cycle.bind).toEqual(['projectId', 'stackId']);
    }
  });

  it('ask an agent every time something is turned on, and let a plan through', () => {
    const [, plan, put] = ROUTES;
    expect(plan.cycle.dryRun(null)).toBe(true);
    const { asks } = put.cycle.everyTime;
    expect([asks({ create: true }), asks({ setUp: ['api'] })]).toEqual([
      true,
      true,
    ]);
    expect([asks({}), asks({ create: false })]).toEqual([false, false]);
  });

  it.each(ROUTES.map((r) => [r.verb, r.path]))(
    'keep %s %s closed to guests',
    (verb, path) => {
      expect(isSandboxAllowed(verb, path, true)).toBe(false);
      expect(isSandboxAllowed(verb, at(path))).toBe(false);
    },
  );
});

describe('a request to them', () => {
  let app: INestApplication;
  let user: object;
  let held: string[];
  const calls: unknown[][] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [StackPreviewsController],
      providers: [
        { provide: APP_GUARD, useClass: PermissionsGuard },
        {
          provide: POLICY_ENGINE,
          useValue: {
            check: async (_: unknown, permission: string) =>
              held.includes(permission),
            resolveAccess: async () => ({
              isAdmin: false,
              globalPermissions: new Set(held),
              scopedGrants: [],
            }),
          },
        },
        {
          provide: StackPreviewSettingsService,
          useValue: Object.fromEntries(
            ['get', 'plan', 'set', 'ask'].map((name) => [
              name,
              async (_: unknown, ...args: unknown[]) => {
                calls.push([name, ...args]);
                return {};
              },
            ]),
          ),
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    app.use((req: { user: object }, _: unknown, next: () => void) => {
      req.user = user;
      next();
    });
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    calls.length = 0;
    user = { userId: 'u1', roles: {} };
    held = ['app:read', 'app:write', 'app:create'];
  });
  const send = async (verb: string, path: string, body: object = {}) => {
    const http = request(app.getHttpServer()) as any;
    const { status, body: said } = await http[verb.toLowerCase()](
      at(path),
    ).send(body);
    return { status, code: said.code as string | undefined };
  };

  it('is refused without the permission of the route', async () => {
    for (const { verb, path, permission } of ROUTES) {
      held = ['app:read', 'app:write', 'app:create'].filter(
        (p) => p !== permission,
      );
      expect([path, (await send(verb, path, { number: 1 })).status]).toEqual([
        path,
        403,
      ]);
    }
    expect(calls).toEqual([]);
  });

  it('only shows them to a key limited to temporary instances', async () => {
    user = { ...user, temporaryInstancesOnly: true };
    for (const { verb, path } of ROUTES) {
      const { status, code } = await send(verb, path, { number: 1 });
      expect([verb, path, status < 300, code]).toEqual([
        verb,
        path,
        verb === 'GET',
        verb === 'GET' ? undefined : INSTANCE_CEILING_CODE,
      ]);
    }
  });

  it.each([
    ['PUT', '', { create: 'yes' }],
    ['PUT', '', { hours: 0 }],
    ['PUT', '', { hours: 1.5 }],
    ['PUT', '', { clusterId: 'prod' }],
    ['PUT', '', { delivery: 'email' }],
    ['PUT', '', { setUp: 'api' }],
    ['POST', '/pull-requests', {}],
    ['POST', '/pull-requests', { number: 0 }],
    ['POST', '/pull-requests', { number: 'x' }],
  ])('%s%s is not taken with %j', async (verb, path, body) => {
    expect((await send(verb, `${BASE}${path}`, body)).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('reaches the service as it was asked', async () => {
    await send('PUT', BASE, { create: true, setUp: ['api'] });
    await send('POST', `${BASE}/pull-requests`, { number: 7 });
    expect(calls).toMatchObject([
      ['set', ID, ID, { create: true, setUp: ['api'] }],
      ['ask', ID, ID, { number: 7 }, { agent: false }],
    ]);
  });
});
