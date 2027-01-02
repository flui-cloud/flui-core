jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { CatalogInstallerService } from './catalog-installer.service';

const resume = {
  stoppedAt: 'step' as const,
  step: 'admin',
  done: [],
  tries: 1,
};
const install = { id: 'i1', slug: 'shop', operationId: 'old', resume } as never;

function service(add: () => Promise<void>, reopened = true) {
  const installRepo = {
    reopenFailed: jest.fn().mockResolvedValue(reopened),
    closeAgain: jest.fn(),
  };
  const operationRepo = {
    create: (row: object) => row,
    save: async (row: object) => ({ ...row, id: 'new' }),
    delete: jest.fn(),
  };
  const installQueue = { add: jest.fn(add) };
  const self: CatalogInstallerService = Object.assign(
    Object.create(CatalogInstallerService.prototype),
    {
      logger: { log: jest.fn() },
      definitionRepo: { findById: async () => ({ slug: 'shop' }) },
      installRepo,
      operationRepo,
      installQueue,
    },
  );
  return { self, installRepo, operationRepo, installQueue };
}

describe('putting a failed install back in the queue', () => {
  it('queues the same install once', async () => {
    const { self, installQueue, installRepo } = service(async () => undefined);
    expect(await self.queueAgain(install, resume)).toBe(true);
    expect(installQueue.add).toHaveBeenCalledTimes(1);
    expect(installRepo.closeAgain).not.toHaveBeenCalled();
  });

  it('leaves it failed, to be tried again, when nothing could be queued', async () => {
    const { self, installRepo, operationRepo } = service(async () => {
      throw new Error('queue away');
    });
    await expect(self.queueAgain(install, resume)).rejects.toThrow(
      'queue away',
    );
    expect(installRepo.closeAgain).toHaveBeenCalledWith(install, 'new');
    expect(operationRepo.delete).toHaveBeenCalledWith('new');
  });

  it('queues nothing when somebody else already did', async () => {
    const { self, installQueue } = service(async () => undefined, false);
    expect(await self.queueAgain(install, resume)).toBe(false);
    expect(installQueue.add).not.toHaveBeenCalled();
  });
});
