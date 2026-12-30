import { ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MCP_SCOPE } from '../mcp/constants/mcp-scopes';
import { CURRENT_API_KEY_ID } from '../auth/strategies/api-key.strategy';
import { agentSurfaceHeader } from '../auth/utils/actor-surface';
import { CreateOperatorDto } from './dto/operator.dto';
import { OperatorsController } from './operators.controller';
import { OperatorsService } from './operators.service';

jest.mock('@kubernetes/client-node', () => ({}));

const SHOP = 'a1000000-0000-4000-8000-000000000001';
const SECRETIVE = 'b2000000-0000-4000-8000-000000000002';
const ELSEWHERE = 'd4000000-0000-4000-8000-000000000004';
const ada = { userId: 'ada', email: 'a@x.test' } as never;

function bench(
  over: {
    mine?: number;
    may?: (p: string, id: string) => boolean;
    operator?: object;
    key?: object;
  } = {},
) {
  const may = over.may ?? (() => true);
  const rows: Record<string, unknown>[] = [];
  const minted: unknown[][] = [];
  const revoked: string[] = [];
  const disarmed: string[] = [];
  const keyRow = {
    id: 'key',
    applicationIds: [SHOP],
    projectIds: null,
    ...over.key,
  };
  const service = new OperatorsService(
    {
      count: () => Promise.resolve(over.mine ?? 0),
      findOne: async () => over.operator ?? null,
      update: async () => undefined,
      create: (row: object) => row,
      save: (row: Record<string, unknown>) => {
        rows.push(row);
        return Promise.resolve({ id: 'op', ...row });
      },
    } as never,
    {
      createQueryBuilder: () => {
        const q = {
          where: () => q,
          andWhere: () => q,
          getCount: async () => 0,
        };
        return q;
      },
      findOne: () => Promise.resolve(null),
      countBy: () => Promise.resolve(0),
    } as never,
    {} as never,
    {
      findBy: () =>
        Promise.resolve([
          { id: SHOP, name: 'shop' },
          { id: SECRETIVE, name: 'secretive' },
        ]),
    } as never,
    { countBy: () => Promise.resolve(0), findBy: async () => [] } as never,
    {} as never,
    {} as never,
    {
      generateApiKey: (...args: unknown[]) => {
        minted.push(args);
        return Promise.resolve({ entity: { id: 'key' }, plaintext: 'secret' });
      },
      disarm: (id: string) => Promise.resolve(void disarmed.push(id)),
      revokeById: (id: string) => Promise.resolve(void revoked.push(id)),
      findById: () => Promise.resolve(keyRow),
    } as never,
    {
      can: (_: unknown, permission: string, app: { id: string }) =>
        Promise.resolve(may(permission, app.id)),
      canInWholeProject: (_: unknown, permission: string, id: string) =>
        Promise.resolve(may(permission, id)),
      filterReadable: (_: unknown, apps: { id: string }[]) =>
        Promise.resolve(apps.filter((a) => a.id === SHOP)),
    } as never,
    { tokensOn: () => Promise.resolve(0) } as never,
    { resume: async () => undefined } as never,
    {} as never,
    {} as never,
  );
  return { service, rows, minted, revoked, disarmed };
}

describe('setting up an Operator', () => {
  it('gives it a key kept to what was chosen, which opens nothing until it works', async () => {
    const b = bench();
    const made = await b.service.create(ada, {
      name: 'On call',
      applicationIds: [SHOP],
      actions: ['restart'],
    });
    expect(b.minted).toEqual([
      [
        'On call',
        'ada',
        undefined,
        [MCP_SCOPE.APP_READ, MCP_SCOPE.OBS_READ, MCP_SCOPE.APP_WRITE],
        [SHOP],
        [],
        undefined,
      ],
    ]);
    expect(b.disarmed).toEqual(['key']);
    expect(made).toMatchObject({
      applications: [{ id: SHOP, name: 'shop' }],
      limits: { runsPerDay: 20, triesPerProblem: 2 },
    });
    expect(JSON.stringify(made)).not.toContain('secret"');
  });

  it('makes its revoked key again with every limit the old one had', async () => {
    const until = new Date('2030-01-01T00:00:00Z');
    const b = bench({
      operator: {
        id: 'op',
        name: 'On call',
        ownerUserId: 'ada',
        keyId: 'key',
        actions: ['restart'],
        watches: [],
        suspendedAt: new Date(),
      },
      key: {
        revoked: true,
        expiresAt: until,
        temporaryInstancesOnly: true,
        scopes: [MCP_SCOPE.APP_READ, MCP_SCOPE.ONBOARDING_READ],
      },
    });
    await b.service.resume(ada, 'op');
    expect(b.minted).toEqual([
      ['On call', 'ada', until, [MCP_SCOPE.APP_READ], [SHOP], [], true],
    ]);
  });

  it('never takes a key that lost every scope for one without limits', async () => {
    const b = bench({
      operator: {
        id: 'op',
        name: 'On call',
        ownerUserId: 'ada',
        keyId: 'key',
        actions: [],
        watches: [],
        suspendedAt: new Date(),
      },
      key: { revoked: true, scopes: [MCP_SCOPE.ONBOARDING_READ] },
    });
    await b.service.resume(ada, 'op');
    expect(b.minted[0][3]).toEqual([MCP_SCOPE.ONBOARDING_READ]);
  });

  it('gives one that only looks no right to change', async () => {
    const b = bench();
    await b.service.create(ada, { name: 'Eyes', applicationIds: [SHOP] });
    expect(b.minted[0][3]).not.toContain(MCP_SCOPE.APP_WRITE);
  });

  it.each([
    [
      'nothing to look after',
      { name: 'x' },
      'OPERATOR_NEEDS_SOMETHING_TO_LOOK_AFTER',
    ],
    [
      'an application its owner may only look at',
      { name: 'x', applicationIds: [SECRETIVE], actions: ['restart'] },
      'OPERATOR_CANNOT_REACH',
    ],
    [
      'an unknown application',
      { name: 'x', applicationIds: ['c3000000-0000-4000-8000-000000000003'] },
      'OPERATOR_CANNOT_REACH',
    ],
    [
      'a project its owner may not see',
      { name: 'x', projectIds: [ELSEWHERE] },
      'OPERATOR_CANNOT_REACH',
    ],
  ])('refuses %s, and mints no key', async (_, dto, code) => {
    const b = bench({
      may: (permission, id) =>
        id !== ELSEWHERE && !(permission === 'app:write' && id === SECRETIVE),
    });
    await expect(b.service.create(ada, dto)).rejects.toMatchObject({
      response: { code },
    });
    expect(b.minted).toHaveLength(0);
  });

  it('has a limit for each person', async () => {
    await expect(
      bench({ mine: 10 }).service.create(ada, {
        name: 'x',
        applicationIds: [SHOP],
      }),
    ).rejects.toMatchObject({ response: { code: 'TOO_MANY_OPERATORS' } });
  });

  it.each([
    { name: 'x', actions: ['delete'] },
    { name: 'x', watches: ['anything'] },
    { name: 'x', limits: { runsPerDay: 101 } },
    { name: 'x', limits: { tokensPerDay: 1 } },
    { name: '   ' },
  ])('refuses %j', async (body) => {
    expect(
      await validate(plainToInstance(CreateOperatorDto, body)),
    ).not.toHaveLength(0);
  });
});

describe('who sets up Operators', () => {
  const service = {
    create: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
    suspend: jest.fn(),
    resume: jest.fn(),
    run: jest.fn(),
    list: jest.fn(),
  };
  const controller = (guest = false) =>
    new OperatorsController(
      service as never,
      { isSandboxGuest: () => Promise.resolve(guest) } as never,
    );
  const writes = (c: OperatorsController, req: never) => [
    () => c.create(req, {} as never),
    () => c.update(req, 'id', {}),
    () => c.suspend(req, 'id'),
    () => c.resume(req, 'id'),
    () => c.run(req, 'id', {} as never),
    () => c.remove(req, 'id'),
  ];
  const request = (user: object, more: object = {}) =>
    ({ user: { userId: 'ada', ...user }, headers: {}, ...more }) as never;

  beforeEach(() => jest.clearAllMocks());

  it.each([
    [
      'an agent',
      request({ scopes: ['mcp:app:write'] }, { [CURRENT_API_KEY_ID]: 'k' }),
    ],
    [
      'an Operator',
      request(
        { scopes: ['mcp:app:write'], applicationIds: [SHOP] },
        { [CURRENT_API_KEY_ID]: 'k' },
      ),
    ],
    [
      'the assistant of a person',
      request(
        {},
        {
          headers: { 'x-flui-agent-surface': agentSurfaceHeader('assistant') },
        },
      ),
    ],
    [
      'a key kept to some applications',
      request({ applicationIds: [SHOP] }, { [CURRENT_API_KEY_ID]: 'k' }),
    ],
  ])('is never %s', async (_, req) => {
    for (const write of writes(controller(), req)) {
      await expect(write()).rejects.toBeInstanceOf(ForbiddenException);
    }
    for (const call of Object.values(service))
      expect(call).not.toHaveBeenCalled();
  });

  it('is a person, who may also stop and delete from a space where they cannot be made', async () => {
    const [create, , suspend, resume, run, remove] = writes(
      controller(true),
      request({}),
    );
    for (const refused of [create, resume, run]) {
      await expect(refused()).rejects.toBeInstanceOf(ForbiddenException);
    }
    await suspend();
    await remove();
    expect(service.suspend).toHaveBeenCalled();
    expect(service.remove).toHaveBeenCalled();
  });
});
