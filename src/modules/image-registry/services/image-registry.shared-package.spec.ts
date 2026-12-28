jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ImageRegistryService } from './image-registry.service';

const NAME = 'ghcr.io/acme/shop';
const D = (c: string) => `sha256:${c.repeat(64)}`;

function setup(others: { app: object; kept?: object[] }[]) {
  const app = {
    id: 'staging',
    userId: 'owner',
    imageRef: `${NAME}:new@${D('a')}`,
    sourceConfig: { type: 'git_build', repositoryId: 'repo' },
  };
  const deleteVersion = jest.fn(async (..._args: unknown[]) => undefined);
  const findOthersWithImage = jest.fn(async () => others.map((o) => o.app));
  const service = new ImageRegistryService(
    { findByAppId: async () => [] } as never,
    { findById: async () => app, findOthersWithImage } as never,
    { findOwnedById: async () => ({ owner: 'acme' }) } as never,
    {
      listVersions: async () => [
        { versionId: 1, digest: D('a'), tags: ['new'] },
        { versionId: 2, digest: D('b'), tags: ['old'] },
      ],
      deleteVersion,
    } as never,
    {} as never,
    { findOne: async () => null } as never,
    { versionsKept: 3 } as never,
    {
      findById: async () => null,
      findImagesToKeep: async (id: string) =>
        others.find((o) => (o.app as { id: string }).id === id)?.kept ?? [],
      findImagesOfRevisions: async () => [],
    } as never,
  );
  const remove = (force = false) =>
    service.deleteGhcrTagForApp('staging', 2, 'owner', { force });
  return { remove, deleteVersion, findOthersWithImage };
}

describe('a GitHub package shared by several applications', () => {
  it('keeps an image another one runs, even when the deletion is forced', async () => {
    const shop = {
      id: 'shop',
      name: 'shop',
      imageRef: `${NAME}:old@${D('b')}`,
    };
    const t = setup([{ app: shop }]);
    for (const force of [false, true]) {
      const error = await t.remove(force).catch((e: Error) => e);
      expect((error as Error).message).toBe(
        'Cannot delete this image version: another application runs it.',
      );
    }
    expect(t.findOthersWithImage).toHaveBeenCalledWith('staging', NAME);
    expect(t.deleteVersion).not.toHaveBeenCalled();
  });

  it('keeps one another would go back to, unless it is forced', async () => {
    const t = setup([
      {
        app: { id: 'shop', imageRef: `${NAME}:newer@${D('c')}` },
        kept: [{ imageRef: `${NAME}:old`, imageDigest: D('b') }],
      },
    ]);
    await expect(t.remove()).rejects.toThrow(/Another application would need/);
    await t.remove(true);
    expect(t.deleteVersion).toHaveBeenCalledTimes(1);
  });

  it('removes one nobody else uses', async () => {
    const t = setup([
      { app: { id: 'shop', imageRef: `${NAME}:old@${D('c')}` } },
    ]);
    await t.remove();
    expect(t.deleteVersion).toHaveBeenCalledWith('owner', 'acme', 'shop', 2);
  });
});
