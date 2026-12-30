jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { RepositoriesController } from './repositories.controller';

describe('applying a repository map with a limited key', () => {
  it('asks whether it may create on that cluster before it writes a branch', async () => {
    const apply = jest.fn();
    // Includes the check on the key's own limits.
    const assertCanCreate = jest.fn().mockRejectedValue(new Error('refused'));
    const controller = new RepositoriesController(
      { getRepository: jest.fn() } as never,
      undefined as never,
      undefined as never,
      { apply } as never,
      { assertCanCreate } as never,
    );
    const user = { userId: 'u1', projectIds: ['p-shop'] };

    await expect(
      controller.applyRepositoryMap({ user } as never, 'repo-1', {
        clusterId: 'c2',
      } as never),
    ).rejects.toThrow('refused');
    expect(assertCanCreate).toHaveBeenCalledWith(user, { clusterId: 'c2' });
    expect(apply).not.toHaveBeenCalled();
  });
});
