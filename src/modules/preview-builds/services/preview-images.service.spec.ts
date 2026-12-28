jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));
jest.mock('@kubernetes/client-node', () => ({}));

import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PreviewBuildStatus as S } from '../core/preview-build.core';
import { previewPackageOf } from '../core/preview-workflow.core';
import { PreviewImagesService } from './preview-images.service';

const APP = '3f6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b31';
const OTHER_APP = '4a6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b32';
const OWNER = { applicationId: APP, userId: 'u' };
const COMMIT = 'a'.repeat(40);
const DIGEST = `sha256:${'b'.repeat(64)}`;
const PACKAGE = previewPackageOf('shop', APP);
const PREVIEWS = `ghcr.io/acme/${PACKAGE}`;

function harness(imageRef = `${PREVIEWS}:${COMMIT}`) {
  const old = {
    id: 'b1',
    applicationId: APP,
    imageRef,
    imageDigest: DIGEST,
    commitSha: COMMIT,
  };
  const query: Record<string, unknown> = { getMany: async () => [old] };
  for (const step of ['where', 'andWhere', 'orderBy', 'limit']) {
    query[step] = () => query;
  }
  const builds = {
    createQueryBuilder: () => query,
    update: jest.fn(async (..._: unknown[]) => ({ affected: 1 })),
  };
  const offset = jest.fn(() => query);
  query.offset = offset;
  const workflows = { exists: jest.fn(async () => true) };
  const registry = {
    digestOfTag: jest.fn(async () => DIGEST as string | null),
  };
  const packages = {
    listVersions: jest.fn(async () => [
      { versionId: 1, digest: DIGEST, tags: [COMMIT] },
      { versionId: 2, digest: `sha256:${'c'.repeat(64)}`, tags: ['latest'] },
    ]),
    deleteVersion: jest.fn(),
  };
  const service = new PreviewImagesService(
    builds as never,
    workflows as never,
    registry as never,
    packages as never,
  );
  return { service, builds, registry, packages, offset, workflows };
}

describe('looking for an image', () => {
  it('finds one on GitHub by its tag or its digest', async () => {
    const { service, packages } = harness();
    for (const ref of [`${PREVIEWS}:${COMMIT}`, `${PREVIEWS}:x@${DIGEST}`]) {
      expect(await service.look(OWNER, ref, 'preview')).toEqual({
        state: 'there',
        digest: DIGEST,
      });
    }
    expect(packages.listVersions).toHaveBeenCalledWith('u', 'acme', PACKAGE);
    expect(
      await service.look(OWNER, `${PREVIEWS}:${'e'.repeat(40)}`, 'preview'),
    ).toEqual({ state: 'gone' });
  });

  it('asks the registry of Flui for previews apart from releases', async () => {
    const { service, registry } = harness();
    const ref = `registry.example.test/apps/${APP}-previews:${COMMIT}`;
    await service.look(OWNER, ref, 'preview');
    expect(registry.digestOfTag).toHaveBeenLastCalledWith(
      `${APP}-previews`,
      COMMIT,
    );
    await service.look(
      OWNER,
      `registry.example.test/apps/${APP}:abc@${DIGEST}`,
      'release',
    );
    expect(registry.digestOfTag).toHaveBeenLastCalledWith(APP, DIGEST);
  });

  it('tells an image that is gone from no answer', async () => {
    const { service, packages } = harness();
    const ref = `${PREVIEWS}:${COMMIT}`;
    packages.listVersions.mockRejectedValueOnce(new NotFoundException());
    expect((await service.look(OWNER, ref, 'preview')).state).toBe('gone');
    packages.listVersions.mockRejectedValueOnce(new ForbiddenException('no'));
    expect(await service.look(OWNER, ref, 'preview')).toEqual({
      state: 'unknown',
      reason: 'no',
    });
  });
});

describe('cleaning up old previews', () => {
  it('deletes the version on record and nothing beside it', async () => {
    const { service, packages, builds } = harness();
    expect(await service.cleanUp(APP, 'u')).toBe(1);
    expect(packages.deleteVersion.mock.calls).toEqual([
      ['u', 'acme', PACKAGE, 1],
    ]);
    expect(builds.update).toHaveBeenCalledWith(
      { id: 'b1', status: S.READY, usedAt: expect.anything() },
      { status: S.EXPIRED },
    );
  });

  it.each([
    'ghcr.io/acme/shop',
    'ghcr.io/acme/shop/apps/web',
    'ghcr.io/acme/shop-flui-previews',
    `ghcr.io/acme/${previewPackageOf('shop', OTHER_APP)}`,
    `ghcr.io/acme/${previewPackageOf('shop', APP)}-old`,
    `ghcr.io/acme/apps/${previewPackageOf('shop', APP)}`,
  ])('never opens %s, whatever is on record', async (name) => {
    const { service, packages, builds } = harness(`${name}:${COMMIT}`);
    expect(await service.cleanUp(APP, 'u')).toBe(0);
    expect(packages.listVersions).not.toHaveBeenCalled();
    expect(packages.deleteVersion).not.toHaveBeenCalled();
    expect(builds.update).not.toHaveBeenCalled();
  });

  it('leaves one that somebody named something else too', async () => {
    const { service, packages, builds } = harness();
    packages.listVersions.mockResolvedValue([
      { versionId: 1, digest: DIGEST, tags: [COMMIT, 'keep-me'] },
    ]);
    expect(await service.cleanUp(APP, 'u')).toBe(0);
    expect(packages.deleteVersion).not.toHaveBeenCalled();
    expect(builds.update).not.toHaveBeenCalled();
  });

  it('records what is gone already, and never fails a build for it', async () => {
    const { service, packages, builds } = harness();
    packages.listVersions.mockRejectedValueOnce(new NotFoundException());
    expect(await service.cleanUp(APP, 'u')).toBe(0);
    expect(builds.update).toHaveBeenCalledTimes(1);

    packages.deleteVersion.mockRejectedValueOnce(new ForbiddenException('no'));
    expect(await service.cleanUp(APP, 'u')).toBe(0);
    expect(builds.update).toHaveBeenLastCalledWith(
      { id: 'b1' },
      { status: S.READY },
    );
  });

  it('deletes nothing somebody was handed meanwhile', async () => {
    const { service, packages, builds } = harness();
    builds.update.mockResolvedValue({ affected: 0 });
    expect(await service.cleanUp(APP, 'u')).toBe(0);
    expect(packages.deleteVersion).not.toHaveBeenCalled();
  });

  it('takes an image back before it deletes it', async () => {
    const { service, packages, builds } = harness();
    await service.cleanUp(APP, 'u');
    expect(builds.update.mock.invocationCallOrder[0]).toBeLessThan(
      packages.deleteVersion.mock.invocationCallOrder[0],
    );
  });

  it('keeps the last ten, and none once the previews are removed', async () => {
    const { service, offset, workflows } = harness();
    await service.cleanUp(APP, 'u');
    workflows.exists.mockResolvedValue(false);
    await service.cleanUp(APP, 'u');
    expect(offset.mock.calls).toEqual([[10], [0]]);
  });
});
