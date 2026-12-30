jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { NotFoundException } from '@nestjs/common';
import { GhcrPackagesService } from '../../repositories/services/ghcr-packages.service';
import { ApplicationSourceDeployService } from './application-source-deploy.service';

interface Recorded {
  imageRef: string;
  branch: string;
  appName?: string;
}

/** `versions` is what the registry holds, newest first; `recorded` what Flui knows was built. */
function setup(versions: string[][] | null, recorded: Recorded[]) {
  const packages = Object.create(
    GhcrPackagesService.prototype,
  ) as GhcrPackagesService;
  Object.assign(packages, { logger: { log() {}, warn() {}, error() {} } });
  jest.spyOn(packages, 'listVersions').mockImplementation(async () => {
    if (!versions) throw new NotFoundException();
    return versions.map((tags) => ({ tags })) as never;
  });
  const svc = Object.create(ApplicationSourceDeployService.prototype) as {
    resolveSkipBuildImageRef: (o: object) => Promise<string>;
  };
  Object.assign(svc, {
    logger: { log() {} },
    registry: { host: () => null },
    ghcrPackagesService: packages,
    applicationsRepository: {
      findBuiltImageRefs: async (name: string, branch: string) =>
        recorded
          .filter(
            (i) => i.branch === branch && i.imageRef.startsWith(`${name}:`),
          )
          .map((i) => i.imageRef),
      findAppNamesBuilding: async (name: string) => [
        ...new Set(
          recorded
            .filter((i) => i.imageRef.startsWith(`${name}:`))
            .map((i) => i.appName ?? 'shop'),
        ),
      ],
    },
  });
  return () =>
    svc.resolveSkipBuildImageRef({
      userId: 'u1',
      dto: { repoFullName: 'Acme/Shop' },
      app: null,
      owner: 'Acme',
      repoName: 'Shop',
      branch: 'main',
      name: 'shop',
    });
}

const IMAGE = 'ghcr.io/acme/shop';

describe('skipping the build of an application that does not exist yet', () => {
  it('does not take a newer image built from another branch', async () => {
    const resolve = setup(
      [['fffffff', 'latest'], ['aaaaaaa']],
      [
        { imageRef: `${IMAGE}:fffffff`, branch: 'try' },
        { imageRef: `${IMAGE}:aaaaaaa`, branch: 'main' },
      ],
    );
    await expect(resolve()).resolves.toBe(`${IMAGE}:aaaaaaa`);
  });

  it('asks for an image when none is known to come from the branch', async () => {
    const resolve = setup([['fffffff', 'latest']], []);
    await expect(resolve()).rejects.toThrow('--image');
  });

  it('passes over a recorded image the registry no longer holds', async () => {
    const resolve = setup(
      [['aaaaaaa']],
      [
        { imageRef: `${IMAGE}:bbbbbbb`, branch: 'main' },
        { imageRef: `${IMAGE}:aaaaaaa`, branch: 'main' },
      ],
    );
    await expect(resolve()).resolves.toBe(`${IMAGE}:aaaaaaa`);
  });

  it('asks for an image when another application of the repository uses the same name for its own', async () => {
    const resolve = setup(
      [['aaaaaaa']],
      [
        { imageRef: `${IMAGE}:aaaaaaa`, branch: 'main' },
        { imageRef: `${IMAGE}:bbbbbbb`, branch: 'try', appName: 'worker' },
      ],
    );
    await expect(resolve()).rejects.toThrow(/worker[^]*--image/);
  });

  it('asks for an image when the package is gone', async () => {
    const resolve = setup(null, [
      { imageRef: `${IMAGE}:aaaaaaa`, branch: 'main' },
    ]);
    await expect(resolve()).rejects.toThrow('--image');
  });
});
