jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { AppMigrationController } from '../../app-migration/controllers/app-migration.controller';
import { FullMigrationController } from '../../full-migration/controllers/full-migration.controller';
import { DbMigrationController } from './db-migration.controller';

const user = { userId: 'u1', projectIds: ['p-shop'] };
const req = { user } as never;
const rows: Record<string, unknown> = {
  api: { id: 'api', projectId: 'p-shop' },
  db: { id: 'db', projectId: 'p-other' },
};

const setup = () => {
  const create = jest.fn(async () => ({ id: 'm-1' }));
  const assertCanMigrate = jest.fn(
    async (_u: unknown, app: { projectId: string }) => {
      if (app.projectId !== 'p-shop') throw new Error('refused');
    },
  );
  return {
    create,
    assertCanMigrate,
    access: { assertCanMigrate } as never,
    apps: { findById: async (id: string) => rows[id] ?? null } as never,
  };
};

/** Each of these builds an application or a database on another cluster. */
describe('starting a migration asks about what is moved and where to', () => {
  it('of a database', async () => {
    const s = setup();
    const controller = new DbMigrationController(
      { create: s.create } as never,
      null as never,
      s.access,
      s.apps,
    );
    await expect(
      controller.create(req, { srcAppId: 'db', targetClusterId: 'c2' }),
    ).rejects.toThrow('refused');
    expect(s.assertCanMigrate).toHaveBeenCalledWith(user, rows.db, 'c2');
    expect(s.create).not.toHaveBeenCalled();
  });

  it('of an application with its database: both', async () => {
    const s = setup();
    const controller = new FullMigrationController(
      { create: s.create } as never,
      null as never,
      s.access,
      s.apps,
    );
    await expect(
      controller.create(req, {
        appId: 'api',
        dbAppId: 'db',
        targetClusterId: 'c2',
      }),
    ).rejects.toThrow('refused');
    expect(s.assertCanMigrate).toHaveBeenCalledTimes(2);
    expect(s.create).not.toHaveBeenCalled();
  });

  it('of an application', async () => {
    const s = setup();
    const controller = new AppMigrationController(
      { create: s.create, view: (m: unknown) => m } as never,
      s.access,
      s.apps,
    );
    await expect(
      controller.create(req, {
        srcAppId: 'db',
        targetClusterId: 'c2',
      } as never),
    ).rejects.toThrow('refused');
    expect(s.create).not.toHaveBeenCalled();
    await controller.create(req, {
      srcAppId: 'api',
      targetClusterId: 'c2',
    } as never);
    expect(s.create).toHaveBeenCalledTimes(1);
  });

  it('leaves the answer about a missing application to the service', async () => {
    const s = setup();
    s.create.mockRejectedValue(new Error('not found'));
    const controller = new DbMigrationController(
      { create: s.create } as never,
      null as never,
      s.access,
      s.apps,
    );
    await expect(
      controller.create(req, { srcAppId: 'gone', targetClusterId: 'c2' }),
    ).rejects.toThrow('not found');
    expect(s.assertCanMigrate).not.toHaveBeenCalled();
  });
});
