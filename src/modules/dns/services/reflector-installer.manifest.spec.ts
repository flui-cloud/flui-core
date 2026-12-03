jest.mock('@kubernetes/client-node', () => ({}));

import { createHash } from 'node:crypto';
import {
  pinnedReflectorManifest,
  runsPinnedReflector,
} from './reflector-installer.service';
import { REFLECTOR_IMAGE } from '../../../config/platform-images.config';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const tagged = REFLECTOR_IMAGE.split('@')[0];
const manifest = `spec:\n  containers:\n    - image: "${tagged}"\n`;

describe('the kubernetes-reflector manifest Flui applies', () => {
  it('is refused when it is not the one whose checksum Flui pinned', () => {
    expect(() => pinnedReflectorManifest(manifest)).toThrow(/pinned checksum/);
  });

  it('runs its image by digest once the checksum matches', () => {
    expect(pinnedReflectorManifest(manifest, sha(manifest))).toContain(
      `image: "${REFLECTOR_IMAGE}"`,
    );
  });

  it('leaves a reflector on the pinned image alone and updates one on another', () => {
    const running = (image: string) => ({
      body: { spec: { template: { spec: { containers: [{ image }] } } } },
    });
    expect(runsPinnedReflector(running(REFLECTOR_IMAGE))).toBe(true);
    expect(
      runsPinnedReflector(
        running('docker.io/emberstack/kubernetes-reflector:9.1.36'),
      ),
    ).toBe(false);
  });

  it('is refused when it no longer names the image Flui pinned', () => {
    const other = manifest.replace(
      tagged,
      'docker.io/emberstack/kubernetes-reflector:10.0.0',
    );
    expect(() => pinnedReflectorManifest(other, sha(other))).toThrow(
      /does not run/,
    );
  });
});
