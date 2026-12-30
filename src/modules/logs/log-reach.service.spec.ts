import { In } from 'typeorm';
jest.mock('@kubernetes/client-node', () => ({}));
import { ApplicationAccessService } from '../applications/services/application-access.service';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { SHOWCASE_GRANT, SHOWCASE_TAG } from '../iam/constants/iam-showcase';
import { PolicyEngineService } from '../iam/services/policy-engine.service';
import { AlertAudienceService } from '../observability/services/alert-audience.service';
import { LogReachService } from './log-reach.service';

const APPS = [
  { id: 'web', projectId: 'p1', userId: 'someone', tags: [] },
  { id: 'api', projectId: 'p2', userId: 'me', tags: [] },
  { id: 'shown', projectId: 'p2', userId: 'someone', tags: [SHOWCASE_TAG] },
].map((app) => ({
  ...app,
  slug: app.id,
  name: app.id,
  category: 'user',
  kind: 'APPLICATION',
  clusterId: 'c1',
}));
const NODE_ID = '6f1c1f0e-0d5b-4c0e-9d56-0f7f7f6b1a01';
const NODE = { id: NODE_ID, serverName: 'main-worker-1', clusterId: 'c1' };

type Binding = Record<string, unknown>;
const global = (role: string): Binding => ({
  principalType: 'user',
  principalRef: 'me',
  role,
  scopeType: 'global',
  scopeRef: null,
  selector: null,
});
const on = (role: string, selector: Record<string, unknown>): Binding => ({
  ...global(role),
  scopeType: 'selector',
  selector,
});

/** What a temporary instance holds, when an application is in one. */
let copies: Record<string, unknown>[] = [];

function reachWith(bindings: Binding[]) {
  const query: Record<string, unknown> = {};
  Object.assign(query, {
    where: () => query,
    orWhere: () => query,
    getMany: () => Promise.resolve(bindings),
  });
  const policy = new PolicyEngineService(
    { createQueryBuilder: () => query } as never,
    { find: () => Promise.resolve([]) } as never,
  );
  const access = new ApplicationAccessService(
    policy,
    {
      findBy: () =>
        Promise.resolve([
          { id: 'p1', slug: 'frontend' },
          { id: 'p2', slug: 'backend' },
        ]),
      manager: { find: () => Promise.resolve(copies) },
    } as never,
    {
      findBy: () =>
        Promise.resolve([{ id: 'c1', name: 'prod', provider: 'any' }]),
    } as never,
    {} as never,
  );
  const applications = {
    find: ({ where }: { where: { id?: { value: string[] } } }) =>
      Promise.resolve(
        APPS.filter((app) => !where.id || where.id.value.includes(app.id)),
      ),
  };
  return new LogReachService(
    policy,
    applications as never,
    {
      find: (asked: unknown) => {
        nodesAsked = asked;
        return Promise.resolve([NODE]);
      },
      findOne: ({ where }: { where: Partial<typeof NODE>[] }) =>
        Promise.resolve(
          where.some((asked) =>
            Object.entries(asked).every(([k, v]) => NODE[k] === v),
          )
            ? NODE
            : null,
        ),
    } as never,
    access,
    new AlertAudienceService(policy, {} as never),
  );
}

const person = (more: Partial<AuthenticatedUser> = {}) =>
  ({
    userId: 'me',
    email: 'me@example.test',
    isAdmin: false,
    ...more,
  }) as AuthenticatedUser;

let nodesAsked: unknown;

const EVERYTHING = { applications: undefined };
const ALL_IDS = ['web', 'api', 'shown'];

async function sees(
  bindings: Binding[],
  user = person(),
  asked: Parameters<LogReachService['of']>[1] = EVERYTHING,
) {
  const reach = await reachWith(bindings).of(user, asked);
  return {
    applications: reach.applications.map((app) => app.id),
    servers: reach.servers.length > 0,
    flui: reach.flui,
  };
}

describe('whose lines a person reads', () => {
  it.each([
    ['an administrator', [], person({ isAdmin: true }), ALL_IDS, true, true],
    [
      'an owner of the installation',
      [global('owner')],
      person(),
      ALL_IDS,
      true,
      true,
    ],
    [
      'a maintainer of the installation',
      [global('maintainer')],
      person(),
      ALL_IDS,
      true,
      true,
    ],
    [
      'a platform operator',
      [global('platform_operator')],
      person(),
      [],
      true,
      false,
    ],
    [
      'a viewer of the installation',
      [global('viewer')],
      person(),
      ALL_IDS,
      false,
      false,
    ],
    [
      'an operator of the installation',
      [global('operator')],
      person(),
      ALL_IDS,
      false,
      false,
    ],
    [
      'a viewer of one project',
      [on('viewer', { project: 'frontend' })],
      person(),
      ['web'],
      false,
      false,
    ],
    [
      'a maintainer of one project',
      [on('maintainer', { project: 'frontend' })],
      person(),
      ['web'],
      false,
      false,
    ],
    ['a guest of the showcase', [SHOWCASE_GRANT], person(), [], false, false],
    ['somebody with no role', [], person(), [], false, false],
  ])('%s', async (_who, bindings, user, applications, servers, flui) => {
    const given = bindings.map((b) => ({
      ...global(''),
      ...b,
      ...('selector' in b && b.selector ? { scopeType: 'selector' } : {}),
    }));
    expect(await sees(given, user)).toEqual({ applications, servers, flui });
  });

  it('keeps a guest to what they own, on a cluster they share', async () => {
    const guest = [on('sandbox', { owner: 'me' })];
    expect(await sees(guest)).toEqual({
      applications: ['api'],
      servers: false,
      flui: false,
    });
  });

  it('naming what is out of reach brings nothing', async () => {
    const asked = { applications: ALL_IDS, servers: ['n1'], flui: true };
    expect(
      await sees([on('viewer', { project: 'frontend' })], person(), asked),
    ).toEqual({ applications: ['web'], servers: false, flui: false });
  });

  it('reads an application on display once it is named, and never lists it', async () => {
    const grant = [
      {
        ...global(SHOWCASE_GRANT.role),
        scopeType: 'selector',
        selector: SHOWCASE_GRANT.selector,
      },
    ];
    expect((await sees(grant)).applications).toEqual([]);
    expect(
      (await sees(grant, person(), { applications: ALL_IDS })).applications,
    ).toEqual(['shown']);
  });

  it('keeps a key limited to some applications to those, whoever made it', async () => {
    const key = person({ isAdmin: true, applicationIds: ['web'] });
    expect(await sees([], key)).toEqual({
      applications: ['web'],
      servers: false,
      flui: false,
    });
  });

  it('gives no line to a key that carries no access to data', async () => {
    const key = person({ isAdmin: true, scopes: ['mcp:catalog:read'] });
    expect(await sees([], key)).toEqual({
      applications: [],
      servers: false,
      flui: false,
    });
  });
});

describe('servers asked for', () => {
  const askedFor = async (more: object) => {
    await reachWith([global('owner')]).of(person(), {
      servers: [NODE_ID, 'main-worker-1'],
      ...more,
    });
    return (nodesAsked as { where: Record<string, unknown>[] }).where;
  };

  it('are found by name only within a cluster, and a name never stands for an id', async () => {
    const alone = await askedFor({});
    expect(alone).toHaveLength(1);
    expect(alone[0].id).toEqual(In([NODE_ID]));

    const within = await askedFor({ clusterId: 'c1' });
    expect(within).toHaveLength(2);
    expect(within[1]).toMatchObject({
      clusterId: 'c1',
      serverName: In([NODE_ID, 'main-worker-1']),
    });
  });
});

describe('one server', () => {
  const asOwner = () => reachWith([global('owner')]);

  it('is found by id, and by name only within its cluster', async () => {
    const reach = asOwner();
    expect(await reach.server(person(), NODE_ID)).toBe(NODE);
    expect(await reach.server(person(), 'main-worker-1', 'c1')).toBe(NODE);
    expect(await reach.server(person(), 'main-worker-1', 'c2')).toBeNull();
    expect(await reach.server(person(), 'main-worker-1')).toBeNull();
  });

  it('is refused to who does not run the installation, there or not', async () => {
    const reach = reachWith([global('viewer')]);
    expect(await reach.server(person(), NODE_ID)).toBe('refused');
    expect(await reach.server(person(), 'nothing', 'c1')).toBe('refused');
  });
});

describe('an application in a temporary instance', () => {
  const [web] = APPS as { stackInstanceId?: string }[];
  const real = (state: string, more = {}) => ({
    real: { state, databases: [], checked: {} },
    runs: [{ kind: 'copy' }],
    ...more,
  });
  const lines = async (
    data: unknown,
    more: Partial<AuthenticatedUser> = {},
  ) => {
    copies = [{ id: 'i1', state: 'ready', data, realData: null }];
    const { applications, linesFrom } = await reachWith([]).of(
      person({ isAdmin: true, ...more }),
      {},
    );
    return [applications.map((app) => app.id), linesFrom.get('web')];
  };

  beforeEach(() => (web.stackInstanceId = 'i1'));
  afterEach(() => {
    delete web.stackInstanceId;
    copies = [];
  });

  it('is read by nobody while its copy of real data is being prepared', async () => {
    expect(await lines(real('preparing'))).toEqual([
      ['api', 'shown'],
      undefined,
    ]);
  });

  it('is read from when that was done', async () => {
    const linesFrom = '2026-12-30T10:00:00.000Z';
    expect(await lines(real('ready', { linesFrom }))).toEqual([
      ALL_IDS,
      Date.parse(linesFrom),
    ]);
  });

  it('is all that a key for temporary instances reads, unless people may be in it', async () => {
    const key = { temporaryInstancesOnly: true };
    expect(await lines(null, key)).toEqual([['web'], undefined]);
    const unchecked = real('ready');
    unchecked.real.databases = ['db'];
    expect(await lines(unchecked, key)).toEqual([[], undefined]);
  });
});
