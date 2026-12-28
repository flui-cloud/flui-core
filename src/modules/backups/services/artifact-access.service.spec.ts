jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { NotFoundException } from '@nestjs/common';
import { ArtifactAccessService } from './artifact-access.service';

const ADA = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';

const dump = (id: string, applicationId: string, extra = {}) => ({
  id,
  backupJobId: `job-${id}`,
  engineClass: 'database',
  manifestSummary: { applicationId },
  locations: [{ destinationId: 'dest-ops' }],
  ...extra,
});

const artifacts: Record<string, unknown> = {
  shop: dump('shop', 'app-shop'),
  other: dump('other', 'app-other'),
  gone: dump('gone', 'app-gone'),
  point: dump('point', '', {
    manifestSummary: { kind: 'restore-point', restorePointFor: 'app-other' },
  }),
  platform: {
    id: 'platform',
    backupJobId: 'job-platform',
    engineClass: 'platform',
    manifestSummary: {},
    locations: [],
  },
};

const apps = [
  { id: 'app-shop', projectId: 'p-shop' },
  { id: 'app-other', projectId: 'p-other' },
];

const setup = () => {
  const can = jest.fn(
    async (
      user: { isAdmin?: boolean; projectIds?: string[] },
      action: string,
      app: { id: string; projectId: string },
    ) =>
      action === 'data:access' &&
      (!user.projectIds || user.projectIds.includes(app.projectId)) &&
      (!!user.isAdmin || app.id === 'app-shop'),
  );
  return new ArtifactAccessService(
    { findArtifact: async (id: string) => artifacts[id] ?? null } as never,
    {
      findById: async (id: string) => ({
        id,
        userId: id === 'job-gone' ? BOB : ADA,
      }),
    } as never,
    {
      findById: async (id: string) => ({
        id,
        userId: '33333333-3333-4333-8333-333333333333',
      }),
    } as never,
    {
      findByIdsLite: async (ids: string[]) =>
        apps.filter((a) => ids.includes(a.id)),
    } as never,
    { can } as never,
  );
};

const refused = async (user: unknown, id: string) => {
  const attempt = setup().assertReaches(user as never, id);
  await expect(attempt).rejects.toBeInstanceOf(NotFoundException);
  await expect(attempt).rejects.toThrow(`Backup ${id} not found`);
};

describe('who may use a backup', () => {
  const ada = { userId: ADA };
  const admin = { userId: ADA, isAdmin: true };
  const limited = { ...admin, projectIds: ['p-shop'] };

  it('is whoever reaches the data of the application it was taken from', async () => {
    await expect(
      setup().assertReaches(ada as never, 'shop'),
    ).resolves.toBeUndefined();
    await refused(ada, 'other');
  });

  it('answers the same about a backup that does not exist', () =>
    refused(ada, 'missing'));

  it('reads the application of a restore point too', () =>
    refused(ada, 'point'));

  it('goes by who owns the backup once the application is gone', async () => {
    await expect(
      setup().assertReaches({ userId: BOB } as never, 'gone'),
    ).resolves.toBeUndefined();
    await refused(ada, 'gone');
  });

  it('or by who owns the destination that holds it', async () => {
    await expect(
      setup().assertReaches(
        { userId: '33333333-3333-4333-8333-333333333333' } as never,
        'gone',
      ),
    ).resolves.toBeUndefined();
  });

  it('is an administrator for everything, but not through a limited key', async () => {
    for (const id of ['shop', 'other', 'gone', 'platform']) {
      await expect(
        setup().assertReaches(admin as never, id),
      ).resolves.toBeUndefined();
    }
    await expect(
      setup().assertReaches(limited as never, 'shop'),
    ).resolves.toBeUndefined();
    await refused(limited, 'other');
    await refused(limited, 'gone');
    await refused(limited, 'platform');
  });

  it('keeps a list to what the caller reaches', async () => {
    const all = Object.values(artifacts) as never[];
    const ids = async (user: unknown) =>
      (await setup().reachable(user as never, all)).map(
        (a: { id: string }) => a.id,
      );
    await expect(ids(admin)).resolves.toHaveLength(5);
    await expect(ids(limited)).resolves.toEqual(['shop']);
    await expect(ids(ada)).resolves.toEqual(['shop', 'platform']);
  });
});
