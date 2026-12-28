import { load } from 'js-yaml';
import { ApplicationManifestGeneratorService } from './application-manifest-generator.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { previewPackageOf } from '../../preview-builds/core/preview-workflow.core';
import { ApplicationEntity } from '../entities/application.entity';

/**
 * A monorepo application built from a subdirectory. On GHCR its package is
 * `{repo}/{subPath}`, and an image without that segment is a mis-composed
 * reference. On the instance's own registry the repository is the
 * application's id: the same build, a different name, and it must deploy.
 */
describe('the image of a monorepo application built from a subdirectory', () => {
  const generator = new ApplicationManifestGeneratorService({
    encrypt: (v: string) => v,
    decrypt: (v: string) => v,
  } as unknown as EncryptionService);

  const app = (over: Partial<ApplicationEntity>) =>
    ({
      id: '2d2b7dcb-4fc7-48ce-887e-6829527c5b13',
      slug: 'flui-center-70ff90',
      name: 'flui-center',
      k8sNamespace: 'team',
      replicas: 1,
      sourceConfig: {
        type: 'git_build',
        branch: 'center',
        subPath: 'apps/center',
      },
      ...over,
    }) as unknown as ApplicationEntity;

  const imageOf = (a: ApplicationEntity) => {
    const workload = generator
      .generateForDockerImage(a)
      .find((m) => m.kind === 'Deployment' || m.kind === 'StatefulSet')!;
    const doc = load(workload.yaml) as {
      spec: { template: { spec: { containers: Array<{ image: string }> } } };
    };
    return doc.spec.template.spec.containers[0].image;
  };

  it('deploys its own image from the instance registry, which has no subPath in its name', () => {
    const ref =
      'registry.example.test/apps/2d2b7dcb-4fc7-48ce-887e-6829527c5b13:90b4a04';
    expect(
      imageOf(
        app({ imageRef: ref, imageRegistryHost: 'registry.example.test' }),
      ),
    ).toBe(ref);
  });

  it('still refuses a GHCR image without the subPath', () => {
    expect(() =>
      imageOf(
        app({ imageRef: 'ghcr.io/acme/mono:90b4a04', imageRegistryHost: null }),
      ),
    ).toThrow(/missing the monorepo subPath "apps\/center"/);
  });

  it('deploys one built for a preview, whose package is beside that of the releases', () => {
    const ref = `ghcr.io/acme/${previewPackageOf('mono', '2d2b7dcb-4fc7-48ce-887e-6829527c5b13')}:${'a'.repeat(40)}@sha256:${'b'.repeat(64)}`;
    expect(imageOf(app({ imageRef: ref, imageRegistryHost: null }))).toBe(ref);
    expect(() =>
      imageOf(
        app({
          imageRef: 'ghcr.io/acme/mono-flui-previews:90b4a04',
          imageRegistryHost: null,
        }),
      ),
    ).toThrow(/missing the monorepo subPath/);
  });

  it('still refuses an instance-registry image that belongs to another application', () => {
    expect(() =>
      imageOf(
        app({
          imageRef: 'registry.example.test/apps/someone-else:90b4a04',
          imageRegistryHost: 'registry.example.test',
        }),
      ),
    ).toThrow(/missing the monorepo subPath/);
  });

  it('deploys a GHCR image that carries the subPath', () => {
    const ref = 'ghcr.io/acme/mono/apps/center:90b4a04';
    expect(imageOf(app({ imageRef: ref, imageRegistryHost: null }))).toBe(ref);
  });
});
