jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AppMigrationController } from '../../app-migration/controllers/app-migration.controller';
import { FullMigrationController } from '../../full-migration/controllers/full-migration.controller';
import { DbMigrationController } from './db-migration.controller';

const ADA = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';

type User = { userId: string; isAdmin?: boolean; projectIds?: string[] };
const apps = [
  { id: 'app-shop', projectId: 'p-shop' },
  { id: 'app-other', projectId: 'p-other' },
];

/** Ada reads the shop and may move it; Bob only reads it. */
const access = {
  can: async (user: User, action: string, app: { projectId: string }) =>
    action === 'app:read' &&
    (!user.projectIds || user.projectIds.includes(app.projectId)) &&
    (!!user.isAdmin || app.projectId === 'p-shop'),
  assertCanMigrate: jest.fn(async (user: User) => {
    if (user.userId === BOB) throw new ForbiddenException('may not move it');
  }),
};
const applications = {
  findByIdsLite: async (ids: string[]) =>
    apps.filter((a) => ids.includes(a.id)),
};

const rowOf = (source: string, userId: string) => ({
  id: `m-${source}`,
  userId,
  srcAppId: `app-${source}`,
  appId: `app-${source}`,
  dbAppId: `app-${source}`,
  targetClusterId: 'c2',
});
const rows = [rowOf('shop', ADA), rowOf('other', BOB), rowOf('gone', BOB)];

const service = () => {
  const find = async (id: string) => {
    const row = rows.find((r) => r.id === id);
    if (!row) throw new NotFoundException(`Migration ${id} not found`);
    return row;
  };
  const act = () => jest.fn(async (id: string) => ({ id }));
  return {
    findById: find,
    getView: find,
    listViews: async () => rows,
    view: (row: unknown) => row,
    cutover: act(),
    destroySource: act(),
    abort: act(),
  };
};
type Service = ReturnType<typeof service>;
type AnyController = {
  list(req: unknown): Promise<{ id: string }[]>;
  get(req: unknown, id: string): Promise<{ id: string }>;
  cutover(req: unknown, id: string, dto?: unknown): Promise<unknown>;
  destroySource?(req: unknown, id: string, dto: unknown): Promise<unknown>;
  abort(req: unknown, id: string): Promise<unknown>;
};

const KINDS: Array<[string, (s: Service) => AnyController]> = [
  [
    'a database',
    (s) =>
      new DbMigrationController(
        s as never,
        s as never,
        access as never,
        applications as never,
      ) as never,
  ],
  [
    'an application',
    (s) =>
      new AppMigrationController(
        s as never,
        access as never,
        applications as never,
      ) as never,
  ],
  [
    'an application with its database',
    (s) =>
      new FullMigrationController(
        s as never,
        s as never,
        access as never,
        applications as never,
      ) as never,
  ],
];

describe.each(KINDS)('a migration of %s, by its id', (_name, build) => {
  const ada = { user: { userId: ADA } };
  const bob = { user: { userId: BOB } };
  const admin = { user: { userId: ADA, isAdmin: true } };
  const limited = {
    user: { userId: ADA, isAdmin: true, projectIds: ['p-shop'] },
  };

  it('is read by whoever reads what is moved', async () => {
    const c = build(service());
    await expect(c.get(ada, 'm-shop')).resolves.toMatchObject({ id: 'm-shop' });
    await expect(c.get(bob, 'm-shop')).resolves.toMatchObject({ id: 'm-shop' });
    await expect(c.get(ada, 'm-other')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(c.get(admin, 'm-other')).resolves.toBeDefined();
    await expect(c.get(limited, 'm-other')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('is its starter’s once what it moved is gone', async () => {
    const c = build(service());
    await expect(c.get(bob, 'm-gone')).resolves.toBeDefined();
    await expect(c.get(admin, 'm-gone')).resolves.toBeDefined();
    for (const req of [ada, limited]) {
      await expect(c.get(req, 'm-gone')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    }
  });

  it('is acted on only by whoever may move it', async () => {
    const s = service();
    const c = build(s);
    const actions = [
      (req: unknown, id: string) => c.cutover(req, id, {}),
      (req: unknown, id: string) => c.abort(req, id),
      ...(c.destroySource
        ? [(req: unknown, id: string) => c.destroySource!(req, id, {})]
        : []),
    ];
    for (const act of actions) {
      await expect(act(ada, 'm-other')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(act(bob, 'm-shop')).rejects.toThrow('may not move it');
      await expect(act(limited, 'm-other')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    }
    for (const done of [s.cutover, s.abort, s.destroySource]) {
      expect(done).not.toHaveBeenCalled();
    }
    for (const act of actions) await act(ada, 'm-shop');
    expect(s.cutover.mock.calls[0][0]).toBe('m-shop');
    expect(s.abort.mock.calls[0][0]).toBe('m-shop');
  });

  it('is listed only within the limits of the key', async () => {
    const c = build(service());
    const ids = async (req: unknown) => (await c.list(req)).map((m) => m.id);
    await expect(ids(limited)).resolves.toEqual(['m-shop']);
    await expect(ids(bob)).resolves.toEqual(['m-shop', 'm-gone']);
  });
});
