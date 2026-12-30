jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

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
  asksEveryTime,
  bodyAsksEveryTime,
  composeSentence,
} from '../../action-cycle/action-cycle.core';
import {
  ACTION_CYCLE_KEY,
  ActionCycleDecl,
} from '../../action-cycle/action-cycle.decorator';
import { GOES_TO } from '../../action-cycle/copy-target.core';
import { INSTANCE_CEILING_CODE } from '../../auth/utils/credential-ceiling.util';
import { REQUIRED_PERMISSION_KEY } from '../../iam/decorators/require-permission.decorator';
import { PermissionsGuard } from '../../iam/guards/permissions.guard';
import { POLICY_ENGINE } from '../../iam/interfaces/policy-engine.interface';
import { isSandboxAllowed } from '../../sandbox/constants/sandbox-fence';
import { StackClonesService } from '../services/stack-clones.service';
import { StackClonesController } from './stack-clones.controller';

const ID = '11111111-1111-4111-8111-111111111111';
const BASE = '/projects/:projectId/stacks/:stackId';

const ROUTES = Object.getOwnPropertyNames(
  StackClonesController.prototype,
).flatMap((name) => {
  const handler = StackClonesController.prototype[name];
  const verb = Reflect.getMetadata(METHOD_METADATA, handler);
  if (verb === undefined) return [];
  return [
    {
      verb: RequestMethod[verb],
      path: `${BASE}/${Reflect.getMetadata(PATH_METADATA, handler)}`,
      permission: Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler),
      cycle: Reflect.getMetadata(ACTION_CYCLE_KEY, handler) as
        | ActionCycleDecl
        | undefined,
    },
  ];
});
const cycleOf = (verb: string, ending: string) =>
  ROUTES.find((r) => r.verb === verb && r.path === `${BASE}/${ending}`).cycle;

describe('the routes of permanent copies', () => {
  it('say what they need', () => {
    expect(
      ROUTES.map((r) => [
        `${r.verb} ${r.path.slice(BASE.length)}`,
        r.permission,
      ]),
    ).toEqual([
      ['POST /clone/plan', 'app:create'],
      ['POST /clone', 'app:create'],
      ['POST /clone/from-production/plan', 'data:copy'],
      ['POST /clone/from-production', 'data:copy'],
      ['GET /cloning', 'app:read'],
      ['POST /cloning/retry', 'app:deploy'],
      ['POST /cloning/retry-from-production/plan', 'data:copy'],
      ['POST /cloning/retry-from-production', 'data:copy'],
      ['DELETE /cloning', 'app:delete'],
    ]);
  });

  it('have what an agent does confirmed for one stack', () => {
    for (const { verb, path, cycle } of ROUTES) {
      expect([path, cycle?.action]).toEqual([
        path,
        verb === 'GET' ? undefined : `${verb} ${path}`,
      ]);
      if (!cycle) continue;
      expect(cycle.bind).toEqual(['projectId', 'stackId']);
      expect(cycle.consequence).toBeTruthy();
    }
  });

  it('ask every time for a copy, for giving one up and for vouching for its data, never for a plan', () => {
    expect(cycleOf('POST', 'clone/plan').dryRun(null)).toBe(true);
    const clone = cycleOf('POST', 'clone');
    expect(clone.dryRun).toBeUndefined();
    expect(bodyAsksEveryTime(clone, { name: 'x' })).toBe(true);
    expect(bodyAsksEveryTime(clone, undefined)).toBe(true);
    expect(asksEveryTime(cycleOf('DELETE', 'cloning').action)).toBe(true);
    const retry = cycleOf('POST', 'cloning/retry');
    expect(bodyAsksEveryTime(retry, { dataChecked: true })).toBe(true);
    expect(bodyAsksEveryTime(retry, undefined)).toBe(false);
  });

  it('ask every time for real data, and say what becomes of it', () => {
    for (const route of [
      'clone/from-production/plan',
      'cloning/retry-from-production/plan',
    ]) {
      expect(cycleOf('POST', route).dryRun(null)).toBe(true);
    }
    for (const route of [
      'clone/from-production',
      'cloning/retry-from-production',
    ]) {
      const cycle = cycleOf('POST', route);
      expect(cycle.dryRun).toBeUndefined();
      expect(asksEveryTime(cycle.action)).toBe(true);
      expect(bodyAsksEveryTime(cycle, { withoutAnonymization: true })).toBe(
        true,
      );
      expect(bodyAsksEveryTime(cycle, {})).toBe(false);
      expect(cycle.everyTime.consequence).toContain('Nothing keeps the copy');
      expect(cycle.consequence).toContain('Nothing is written in the original');
    }
  });

  it('say what the copy is called and where it goes', () => {
    const { sentence, clause } = cycleOf('POST', 'clone');
    const read = (body: unknown) =>
      composeSentence(sentence, { stackId: 'Shop' }, clause, body);
    expect(read({ name: 'Two', projectId: ID })).toBe(
      `make permanent copies of stack Shop — called "Two", in project "${ID}", on the same cluster`,
    );
    expect(read({ name: 'a"\nb' })).toContain('called "a\\"\\nb"');
    expect(read({ name: 7 })).toBe('make permanent copies of stack Shop');
    expect(read(null)).toBe('make permanent copies of stack Shop');
  });

  it('say which data is copied and which starts empty', () => {
    const read = (route: string, body: unknown) => {
      const { sentence, clause } = cycleOf('POST', route);
      return composeSentence(sentence, { stackId: 'Shop' }, clause, body);
    };
    const databases = [
      { component: 'postgres', use: 'copy' },
      { component: 'cache', use: 'copy' },
      { component: 'files', use: 'empty' },
    ];
    const whole = 'copying the data of "postgres", "cache", with "files" empty';
    const made = 'clone/from-production';
    expect(read(made, { name: 'Two', databases })).toBe(
      `make a permanent copy of stack Shop with its real data — called "Two", in the same project, on the same cluster, ${whole}`,
    );
    for (const databases of [undefined, []]) {
      expect(read(made, { name: 'Two', databases })).toContain(
        'copying all the data it can but that of Redis and Valkey, messages, secrets and files, as it is now: which data was not said',
      );
    }
    expect(read(made, { databases: [{ component: 7 }, null] })).toContain(
      'copying the data of nothing',
    );
    const again = 'cloning/retry-from-production';
    expect(read(again, { databases })).toContain(`— ${whole}`);
    const placed = {
      name: 'Two',
      projectId: ID,
      clusterId: ID,
      databases,
      uncheckedBackups: true,
      [GOES_TO]: { cluster: 'milan', project: 'Shop', isAway: true },
    };
    const where =
      'in project "Shop", on cluster "milan", not the one of the original';
    const unchecked =
      'loading a backup even where nobody can tell whether it fits';
    expect(read(made, placed)).toContain(
      `— called "Two", ${where}, ${whole}, ${unchecked}`,
    );
    expect(read(again, placed)).toContain(`— ${where}, ${whole}, ${unchecked}`);
    expect(read('clone', placed)).toContain(`— called "Two", ${where}`);
    // What that was is read from the copy, and put beside its name.
    for (const none of [{}, null, { databases: [] }]) {
      expect(read(again, none)).toContain(
        '— copying what was chosen the last time',
      );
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

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [StackClonesController],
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
          provide: StackClonesService,
          useValue: Object.fromEntries(
            [
              'plan',
              'create',
              'planWithData',
              'planDataAgain',
              'copyDataAgain',
              'progress',
              'retry',
              'abandon',
            ].map((name) => [
              name,
              async (_user: unknown, ...args: unknown[]) => {
                calls.push([name, ...args]);
                return { stackId: ID };
              },
            ]),
          ),
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    app.use((req: { user: object }, _res: unknown, next: () => void) => {
      req.user = user;
      next();
    });
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    calls.length = 0;
    user = { userId: 'u1', email: 'u1@example.com', roles: {} };
    held = ['app:read', 'app:create', 'app:deploy', 'app:delete'];
  });

  const send = async (verb: string, path: string, body: object = {}) => {
    const { status, body: said } = await request(app.getHttpServer())
      [verb.toLowerCase() as 'post'](path.replace(/:\w+/g, ID))
      .send(body);
    return { status, code: said.code as string | undefined };
  };

  it('is refused without the permission of the route', async () => {
    for (const { verb, path, permission } of ROUTES) {
      held = ROUTES.map((r) => r.permission as string).filter(
        (p) => p !== permission,
      );
      const { status } = await send(verb, path, { name: 'Two' });
      expect([path, status]).toEqual([path, 403]);
    }
    expect(calls).toEqual([]);
  });

  it('is closed to a key limited to temporary instances, which may only look', async () => {
    user = { ...user, temporaryInstancesOnly: true };
    for (const { verb, path } of ROUTES) {
      const { status, code } = await send(verb, path, { name: 'Two' });
      expect([path, status, code]).toEqual(
        verb === 'GET'
          ? [path, 200, undefined]
          : [path, 403, INSTANCE_CEILING_CODE],
      );
    }
  });

  it('reaches the service as it was asked', async () => {
    await send('POST', `${BASE}/clone`, { name: ' Two ', clusterId: ID });
    await send('POST', `${BASE}/cloning/retry`);
    await send('POST', `${BASE}/cloning/retry`, { dataChecked: true });
    expect(calls).toMatchObject([
      ['create', ID, ID, { name: 'Two', clusterId: ID }],
      ['retry', ID, ID, false],
      ['retry', ID, ID, true],
    ]);
  });

  it('says of each component whether its data is copied, in the same words everywhere', async () => {
    held = ['data:copy'];
    const databases = [{ component: 'cache', use: 'copy' }];
    for (const { path } of ROUTES.filter((r) =>
      r.path.includes('from-production'),
    )) {
      calls.length = 0;
      const body = { name: 'Two', confirm: 'Shop' };
      const given = await send('POST', path, { ...body, databases });
      expect([path, given.status < 300]).toEqual([path, true]);
      expect(calls[0]).toContainEqual(expect.objectContaining({ databases }));
      for (const wrong of [
        [{ component: 'cache', use: 'maybe' }],
        [{ use: 'copy' }],
        'cache',
      ]) {
        const { status } = await send('POST', path, {
          ...body,
          databases: wrong,
        });
        expect([path, wrong, status]).toEqual([path, wrong, 400]);
      }
    }
  });

  it('takes null for what is left out', async () => {
    held = ['data:copy'];
    for (const { path } of ROUTES.filter((r) =>
      r.path.includes('from-production'),
    )) {
      calls.length = 0;
      const none = { databases: null, dataKeys: null };
      const { status } = await send('POST', path, {
        ...{ name: 'Two', confirm: 'Shop' },
        ...none,
      });
      expect([path, status < 300]).toEqual([path, true]);
      expect(JSON.stringify(calls[0])).not.toContain('null');
    }
  });

  it.each([
    ['no name', {}],
    ['a blank name', { name: '  ' }],
    ['a project that is not an id', { name: 'Two', projectId: 'other' }],
    [
      'an answer without its value',
      {
        name: 'Two',
        answers: [{ component: 'api', name: 'KEY', use: 'value' }],
      },
    ],
  ])('is not taken with %s', async (_what, body) => {
    expect((await send('POST', `${BASE}/clone`, body)).status).toBe(400);
    expect(calls).toEqual([]);
  });
});
