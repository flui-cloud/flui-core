jest.mock('@kubernetes/client-node', () => ({}));

import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { CatalogController } from './catalog.controller';

/** F-102: another tenant's building block is neither listed, reused nor read through its install. */
describe('catalog reuse and install reads respect ownership', () => {
  const apps: Record<string, { id: string; userId: string }> = {
    mine: { id: 'mine', userId: 'guest' },
    theirs: { id: 'theirs', userId: 'other' },
  };
  const access = {
    can: jest.fn(
      async (user: { userId: string }, _p: string, app: { userId: string }) =>
        app.userId === user.userId,
    ),
    assertCanCreate: jest.fn(async () => ({ isSandbox: true })),
  };
  const resolver = {
    findReusableInstances: jest.fn(
      async (
        _slug: string,
        _cluster: string,
        visible: (a: unknown[]) => Promise<unknown[]>,
      ) => visible(Object.values(apps)),
    ),
  };
  const installs = {
    findById: jest.fn(async (id: string) =>
      id === 'i-other'
        ? { id, userId: 'other', applicationIds: ['theirs'] }
        : null,
    ),
  };
  const installer = {
    preflight: jest.fn(async () => undefined),
    install: jest.fn(async () => ({ install: { id: 'new' } })),
  };
  const controller = new CatalogController(
    { resolveConnectedTarget: jest.fn(async () => null) } as never,
    installer as never,
    resolver as never,
    installs as never,
    {} as never,
    access as never,
    { findById: jest.fn(async (id: string) => apps[id] ?? null) } as never,
  );
  const req = { user: { userId: 'guest', isAdmin: false } } as never;

  it('lists only the building blocks the caller may change', async () => {
    await expect(
      controller.listReusableInstances('postgresql', 'c1', req),
    ).resolves.toEqual([apps.mine]);
  });

  it('refuses to wire someone else’s building block into an install', async () => {
    await expect(
      controller.install(
        'umami',
        {
          clusterId: 'c1',
          dependencyChoices: [
            {
              as: 'db',
              mode: 'reuse_existing',
              existingApplicationId: 'theirs',
            },
          ],
        } as never,
        req,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('turns away a request with missing inputs before a demo area is taken', async () => {
    installer.preflight.mockRejectedValueOnce(
      new BadRequestException('Some inputs this app needs are missing'),
    );
    access.assertCanCreate.mockClear();
    await expect(
      controller.install('gitea', { clusterId: 'c1' } as never, req),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(access.assertCanCreate).not.toHaveBeenCalled();
  });

  it('refuses an entry the trial excludes when the target is a trial area', async () => {
    installer.install.mockClear();
    await expect(
      controller.install('harbor', { clusterId: 'c1' } as never, req),
    ).rejects.toMatchObject({
      response: { code: 'SANDBOX_CATALOG_EXCLUDED' },
    });
    expect(installer.install).not.toHaveBeenCalled();
  });

  const reachesInstaller = (slug: string) =>
    controller
      .install(slug, { clusterId: 'c1' } as never, req)
      .then(
        () => true,
        (err: unknown) => !(err instanceof ForbiddenException),
      )
      .then((passed) => passed && installer.install.mock.calls.length > 0);

  it('installs the same entry anywhere else', async () => {
    installer.install.mockClear();
    access.assertCanCreate.mockResolvedValueOnce({ isSandbox: false });
    await expect(reachesInstaller('harbor')).resolves.toBe(true);
  });

  it('takes the excluded list from the environment, the same for everyone', async () => {
    process.env.SANDBOX_CATALOG_EXCLUDED = 'umami';
    try {
      installer.install.mockClear();
      await expect(reachesInstaller('harbor')).resolves.toBe(true);
      installer.install.mockClear();
      await expect(reachesInstaller('umami')).resolves.toBe(false);
    } finally {
      delete process.env.SANDBOX_CATALOG_EXCLUDED;
    }
  });

  it('does not show another person’s install', async () => {
    await expect(controller.getInstall('i-other', req)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  describe('an administrator’s key limited to some applications', () => {
    const asked = access.can.getMockImplementation()!;
    const key = {
      user: { userId: 'other', isAdmin: true, applicationIds: ['mine'] },
    } as never;
    beforeEach(() =>
      access.can.mockImplementation(async (_u, _p, app) => app === apps.mine),
    );
    afterEach(() => access.can.mockImplementation(asked));

    it('is offered only those to reuse', async () => {
      await expect(
        controller.listReusableInstances('postgresql', 'c1', key),
      ).resolves.toEqual([apps.mine]);
    });

    it('does not read an install made of others, even its own', async () => {
      await expect(
        controller.getInstall('i-other', key),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('still follows an install it has just started', async () => {
      installs.findById.mockResolvedValueOnce({
        id: 'i-new',
        userId: 'other',
        applicationIds: [],
      });
      await expect(controller.getInstall('i-new', key)).resolves.toMatchObject({
        id: 'i-new',
      });
    });
  });
});
