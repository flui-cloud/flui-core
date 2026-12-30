jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ImageRegistryService } from './image-registry.service';

const HOST = 'api.example.test';
const APP = '11111111-1111-4111-8111-111111111111';
const NAME = `${HOST}/apps/${APP}`;
const CURRENT = `sha256:${'a'.repeat(64)}`;
const OLD = `sha256:${'b'.repeat(64)}`;

function harness(
  kept: { imageRef: string; imageDigest: string | null }[] = [],
  running: { imageRef: string; imageDigest: string | null } | null = null,
) {
  const app = {
    id: APP,
    userId: 'owner',
    imageRegistryHost: HOST,
    imageRef: `${NAME}:new1234`,
    currentRevisionId: 'r9',
  };
  const removed: string[] = [];
  const deployed: string[] = [];
  const ghcr = { listVersions: jest.fn(), deleteVersion: jest.fn() };
  const svc = new ImageRegistryService(
    { findByAppId: async () => [] } as never,
    { findById: async () => app } as never,
    { findOwnedById: jest.fn() } as never,
    ghcr as never,
    {
      triggerDeployWithImage: async (_id: string, ref: string) => {
        deployed.push(ref);
        return { id: 'op' };
      },
    } as never,
    { findOne: async () => null } as never,
    {
      versionsKept: 3,
      listVersions: async () => [
        { versionId: 1, digest: CURRENT, tags: ['new1234', 'latest'] },
        { versionId: 2, digest: OLD, tags: ['old1234'] },
      ],
      deleteDigest: async (_id: string, digest: string) => {
        removed.push(digest);
      },
    } as never,
    {
      findImagesToKeep: async () => kept,
      findById: async () => running,
      findImagesOfRevisions: async () =>
        kept.map((image, i) => ({
          ...image,
          revisionNumber: 3 - i,
          createdAt: new Date(0),
        })),
    } as never,
  );
  jest.spyOn(svc, 'setActiveImage').mockResolvedValue(undefined as never);
  return { svc, removed, deployed, ghcr };
}

describe('image versions of an application on the instance registry', () => {
  it('lists them from the registry, never from GitHub', async () => {
    const { svc, ghcr } = harness();
    const tags = await svc.listGhcrTagsForApp(APP, 'owner');
    expect(tags.map((t) => t.imageRef)).toEqual([
      `${NAME}:new1234`,
      `${NAME}:old1234`,
    ]);
    expect(ghcr.listVersions).not.toHaveBeenCalled();
  });

  it('deletes an old version, and refuses the one running', async () => {
    const { svc, removed } = harness();
    await svc.deleteGhcrTagForApp(APP, 2, 'owner');
    expect(removed).toEqual([OLD]);
    await expect(
      svc.deleteGhcrTagForApp(APP, 1, 'owner'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([
    ['by its content, its tag moved', `${NAME}:new1234`, OLD],
    ['by its tag, its content unknown', `${NAME}:old1234`, null],
  ])(
    'deletes one a rollback returns to, %s, only when forced, and says what is lost',
    async (_how, imageRef, imageDigest) => {
      const { svc, removed } = harness([{ imageRef, imageDigest }]);
      await expect(svc.deleteGhcrTagForApp(APP, 2, 'owner')).rejects.toThrow(
        /rollback.*Force/,
      );
      expect(removed).toEqual([]);
      const lost = await svc.deleteGhcrTagForApp(APP, 2, 'owner', {
        force: true,
      });
      expect(removed).toEqual([OLD]);
      expect(lost.map((r) => r.revisionNumber)).toEqual([3]);
    },
  );

  it('never deletes the content that runs, whatever its tag means now and whatever is forced', async () => {
    const { svc, removed } = harness([], {
      imageRef: `${NAME}:new1234`,
      imageDigest: OLD,
    });
    await expect(
      svc.deleteGhcrTagForApp(APP, 2, 'owner', { force: true }),
    ).rejects.toThrow(/currently deployed/);
    expect(removed).toEqual([]);
  });

  it('does not take a part out of a multi-platform image it needs', async () => {
    const at = (seconds: number) => `2026-12-20T10:00:0${seconds}Z`;
    const part = `sha256:${'c'.repeat(64)}`;
    const stray = `sha256:${'d'.repeat(64)}`;
    const { svc } = harness([
      { imageRef: `${NAME}:old1234`, imageDigest: OLD },
    ]);
    const removed: string[] = [];
    jest.spyOn(svc as never, 'imageStoreFor').mockResolvedValue({
      remove: async (v: { digest: string }) => removed.push(v.digest),
      versions: [
        { versionId: 2, digest: OLD, tags: ['old1234'], createdAt: at(2) },
        { versionId: 3, digest: part, tags: [], createdAt: at(1) },
        {
          versionId: 4,
          digest: stray,
          tags: [],
          createdAt: '2026-12-01T10:00:00Z',
        },
      ],
    } as never);
    await expect(svc.deleteGhcrTagForApp(APP, 3, 'owner')).rejects.toThrow(
      BadRequestException,
    );
    await svc.deleteGhcrTagForApp(APP, 4, 'owner');
    expect(removed).toEqual([stray]);
  });

  it('says what a tag means now, and nothing when the registry does not answer', async () => {
    const { svc } = harness();
    const app = { id: APP, imageRegistryHost: HOST } as never;
    expect(await svc.digestOfTag(app, `${NAME}:old1234`)).toBe(OLD);
    expect(await svc.digestOfTag(app, `other.test/x:old1234`)).toBeNull();
    jest
      .spyOn(svc as never, 'imageStoreFor')
      .mockRejectedValue(new Error('down') as never);
    expect(await svc.digestOfTag(app, `${NAME}:old1234`)).toBeNull();
  });

  it('redeploys a tag from the application’s own repository', async () => {
    const { svc, deployed } = harness();
    await svc.redeployGhcrTag(APP, 'old1234');
    expect(deployed).toEqual([`${NAME}:old1234@${OLD}`]);
  });

  it('deploys an image by its content: the server may still have its tag from before', async () => {
    const { svc, deployed } = harness();
    const image = { appId: APP, imageRef: `${NAME}:old1234` };
    jest.spyOn(svc, 'getImage').mockResolvedValue(image as never);
    await svc.deployImageById('i1', 'owner');
    jest.spyOn(svc, 'digestOfTag').mockResolvedValue(null);
    await svc.deployImageById('i1', 'owner');
    Object.assign(image, { imageDigest: CURRENT });
    await svc.deployImageById('i1', 'owner');
    expect(deployed).toEqual([
      `${NAME}:old1234@${OLD}`,
      `${NAME}:old1234`,
      `${NAME}:old1234@${CURRENT}`,
    ]);
  });

  it('keeps the versions to the application’s owner', async () => {
    const { svc } = harness();
    await expect(
      svc.listGhcrTagsForApp(APP, 'someone-else'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('recording a build that was not released', () => {
  function recording() {
    const cleared = jest.fn();
    const update = jest.fn();
    const svc = new ImageRegistryService(
      {
        findByImageRef: async () => null,
        save: async (row: object) => ({ id: 'i1', ...row }),
        clearCurrentlyDeployed: cleared,
        update,
      } as never,
      ...(Array(7).fill({}) as [
        never,
        never,
        never,
        never,
        never,
        never,
        never,
      ]),
    );
    const record = (released?: boolean) =>
      svc.recordImage({
        appId: APP,
        imageRef: `${NAME}:abc1234`,
        commitSha: 'abc1234',
        branch: 'main',
        released,
      });
    return { record, cleared, update };
  }

  it('leaves the running version marked as the running one', async () => {
    const { record, cleared, update } = recording();
    const image = await record(false);
    expect(image.isCurrentlyDeployed).toBe(false);
    expect(cleared).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('marks it as running once it is released', async () => {
    const { record, cleared } = recording();
    expect((await record(true)).isCurrentlyDeployed).toBe(true);
    expect(cleared).toHaveBeenCalledWith(APP);
  });
});
