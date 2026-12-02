import { K3S_ARTIFACTS, k3sArtifactEnv } from './k3s-artifacts.config';
import { RELEASE } from './release.config';

describe('K3s artifact checksums', () => {
  it('cover the K3s version this release installs', () => {
    expect(K3S_ARTIFACTS[RELEASE.k3s.version]).toBeDefined();
  });

  it('are full SHA-256 digests', () => {
    for (const a of Object.values(K3S_ARTIFACTS)) {
      for (const sum of [a.installer, a.binary.amd64, a.binary.arm64]) {
        expect(sum).toMatch(/^[a-f0-9]{64}$/);
      }
    }
  });

  it('reach the boot script as variables, empty for a version Flui has no checksums for', () => {
    expect(k3sArtifactEnv(RELEASE.k3s.version).K3S_SHA256_AMD64).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(k3sArtifactEnv('v0.0.0+k3s1')).toEqual({
      K3S_INSTALL_SHA256: '',
      K3S_SHA256_AMD64: '',
      K3S_SHA256_ARM64: '',
    });
  });
});
