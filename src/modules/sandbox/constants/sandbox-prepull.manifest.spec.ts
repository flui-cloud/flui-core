import { loadAll } from 'js-yaml';
import { buildPrepullManifest } from './sandbox-prepull.manifest';
import { STATIC_TRUE_IMAGE } from '../../../config/platform-images.config';

type Container = {
  name: string;
  image: string;
  command: string[];
  volumeMounts?: Array<{ name: string; mountPath: string }>;
};

const podOf = (images: string[]) => {
  const [, daemonSet] = loadAll(
    buildPrepullManifest('flui-sandbox-prepull', images),
  ) as Array<{
    spec: {
      template: {
        spec: {
          initContainers: Container[];
          volumes: Array<{ name: string; emptyDir?: object }>;
        };
      };
    };
  }>;
  return daemonSet.spec.template.spec;
};

describe('the images warmed for guests', () => {
  const images = [
    'codercom/code-server:4.146.0',
    'ghcr.io/flui-cloud/flui-lab:1.0.0',
    'library/redis:8-alpine',
  ];

  it('are pulled even when one of them has no shell, so the ones after it are pulled too', () => {
    const pulls = podOf(images).initContainers.filter((c) =>
      c.name.startsWith('pull-'),
    );
    expect(pulls.map((c) => c.image)).toEqual(images);
    for (const pull of pulls) {
      expect(pull.command).toEqual(['/noop/true']);
      expect(pull.volumeMounts).toEqual([{ name: 'noop', mountPath: '/noop' }]);
    }
  });

  it('get the static true from a first container, before any of them runs', () => {
    const pod = podOf(images);
    const [first] = pod.initContainers;
    expect(first.image).toBe(STATIC_TRUE_IMAGE);
    expect(first.command).toEqual(['cp', '/bin/busybox', '/noop/true']);
    expect(pod.volumes).toEqual([
      { name: 'noop', emptyDir: { sizeLimit: '16Mi' } },
    ]);
  });
});
