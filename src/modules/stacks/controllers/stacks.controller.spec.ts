jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ACTION_CYCLE_KEY } from '../../action-cycle/action-cycle.decorator';
import { REQUIRED_PERMISSION_KEY } from '../../iam/decorators/require-permission.decorator';
import { isSandboxAllowed } from '../../sandbox/constants/sandbox-fence';
import { CreateStackDto } from '../dto/stack-request.dto';
import { StacksController } from './stacks.controller';

const ID = '11111111-1111-4111-8111-111111111111';

const base = `/${Reflect.getMetadata(PATH_METADATA, StacksController)}`;
const ROUTES = Object.getOwnPropertyNames(StacksController.prototype)
  .map((name) => {
    const handler = (
      StacksController.prototype as unknown as Record<string, object>
    )[name];
    const path = Reflect.getMetadata(PATH_METADATA, handler) as string;
    return {
      name,
      verb: RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler)],
      path: path === '/' ? base : `${base}/${path}`,
      permission: Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler),
      cycle: Reflect.getMetadata(ACTION_CYCLE_KEY, handler) as
        | {
            action: string;
            bind?: string[];
            clause?: (body: unknown) => string | undefined;
            dryRun?: (body: unknown) => boolean;
            everyTime?: { asks(body: unknown): boolean; consequence: string };
          }
        | undefined,
    };
  })
  .filter((route) => route.verb);

describe('the stack routes', () => {
  it('say what they need, and the ones that write ask an agent to have it confirmed', () => {
    expect(
      ROUTES.map((r) => [
        `${r.verb} ${r.path.slice(base.length)}`,
        r.permission,
        r.cycle?.action,
      ]),
    ).toEqual([
      ['GET ', 'app:read', undefined],
      ['GET /suggestions', 'app:read', undefined],
      ['GET /:stackId', 'app:read', undefined],
      ['GET /:stackId/export', 'app:read', undefined],
      ['POST /import', 'app:create', `POST ${base}/import`],
      ['POST ', 'app:write', `POST ${base}`],
      ['PATCH /:stackId', 'app:write', `PATCH ${base}/:stackId`],
      [
        'PUT /:stackId/components',
        'app:write',
        `PUT ${base}/:stackId/components`,
      ],
      ['DELETE /:stackId', 'app:write', `DELETE ${base}/:stackId`],
    ]);
  });

  it('bind every id of the path, so an approval holds for one project and one stack', () => {
    for (const { name, cycle } of ROUTES) {
      if (!cycle || name === 'import') continue;
      const inPath = [...cycle.action.matchAll(/:(\w+)/g)].map((m) => m[1]);
      expect(cycle.bind).toEqual(inPath);
    }
  });

  it('ask every time a stack goes with its temporary instances, saying their data is lost', () => {
    const { cycle } = ROUTES.find((r) => r.verb === 'DELETE')!;
    expect(cycle!.everyTime!.asks({ removeInstances: [ID] })).toBe(true);
    expect(cycle!.everyTime!.asks({})).toBe(false);
    expect(cycle!.everyTime!.asks(undefined)).toBe(false);
    expect(cycle!.everyTime!.consequence).toMatch(/cannot be recovered/);
  });

  it('ask about every import, naming what it brings, and let a plan through', () => {
    const { cycle } = ROUTES.find((r) => r.name === 'import')!;
    const manifest = `kind: Stack
apiVersion: flui.cloud/v1beta1
metadata:
  name: Shop
components:
  - name: search
    catalog:
      slug: search
`;
    expect(cycle!.bind).toBeUndefined();
    expect(cycle!.clause!({ manifest })).toBe('"Shop" with search');
    expect(cycle!.clause!({ manifest: 'kind: [' })).toBeUndefined();
    expect(cycle!.clause!(null)).toBeUndefined();
    expect(cycle!.dryRun!({ manifest, planOnly: true })).toBe(true);
    for (const body of [null, { planOnly: 'true' }, { planOnly: 1 }, {}]) {
      expect(cycle!.dryRun!(body)).toBe(false);
    }
  });

  it.each(ROUTES.map((r) => [r.verb, r.path]))(
    'keep %s %s closed to guests',
    (verb, path) => {
      const asked = path.replace(':projectId', ID).replace(':stackId', ID);
      expect(isSandboxAllowed(verb, path, true)).toBe(false);
      expect(isSandboxAllowed(verb, asked)).toBe(false);
    },
  );
});

describe('what a stack request may hold', () => {
  const problems = async (more: object) =>
    (
      await validate(
        plainToInstance(CreateStackDto, {
          name: ' Shop ',
          components: [{ applicationId: ID, name: 'web' }],
          ...more,
        }),
      )
    ).map((e) => e.property);

  it('takes a name and applications', async () => {
    expect(await problems({})).toEqual([]);
  });

  it.each([
    ['an empty name', { name: '  ' }, 'name'],
    ['no component', { components: [] }, 'components'],
    [
      'a component name with capitals',
      { components: [{ applicationId: ID, name: 'Web' }] },
      'components',
    ],
    [
      'an address with a password in it',
      {
        sharedDependencies: [
          { name: 'db', address: 'postgres://u:pw@db.example.com' },
        ],
      },
      'sharedDependencies',
    ],
    [
      'an address with a token in it',
      {
        sharedDependencies: [
          { name: 'api', address: 'https://api.example.com/?token=x' },
        ],
      },
      'sharedDependencies',
    ],
  ])('refuses %s', async (_what, more, property) => {
    expect(await problems(more)).toEqual([property]);
  });
});
