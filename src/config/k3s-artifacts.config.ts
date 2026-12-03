/**
 * Checksums of the K3s installer and binaries a node downloads, per version.
 *
 * The bootstrap refuses a binary that does not match. A version missing here is
 * still checked, against the list published with the same K3s release, which
 * proves the download is intact but not that the release is the one Flui
 * tested. Every version a release pins in `RELEASE.k3s` belongs here.
 */
export interface K3sArtifacts {
  /** `install.sh` at the version's tag. */
  installer: string;
  binary: { amd64: string; arm64: string };
}

export const K3S_ARTIFACTS: Readonly<Record<string, K3sArtifacts>> = {
  'v1.35.11+k3s1': {
    installer:
      '8598e002e61d658fed7b7542fc6d2c66d8da6eae69e088830105d2ee1ffb6d91',
    binary: {
      amd64: 'd8f79c8c5773ba5ac5709f20e2ad79019f2e61c9674a3a5d60b366f597cb5e97',
      arm64: '089e966dccae8165de3903b19e794b6fa64e5a23a8d9c891d2ad871c7d0daf09',
    },
  },
  'v1.35.10+k3s1': {
    installer:
      '8598e002e61d658fed7b7542fc6d2c66d8da6eae69e088830105d2ee1ffb6d91',
    binary: {
      amd64: '5cd49f0faca5b2ea4355d4761e7b1445b8aa05cd50e612fd9c370551db49e5e2',
      arm64: '0c780ef4b6275bd27c77ed64a647fa1d859b1bd60597ad420f3243c261e5ffb6',
    },
  },
  'v1.35.4+k3s1': {
    installer:
      '8598e002e61d658fed7b7542fc6d2c66d8da6eae69e088830105d2ee1ffb6d91',
    binary: {
      amd64: '080498ece50acdaf23fe5d736f41c616e276a89a4e5605a3f274f39b0fcee85b',
      arm64: '53eab87ef5601265a6cbd09756840646693e71db84ee8578884d8f7749345a73',
    },
  },
};

export function k3sArtifactEnv(version: string): Record<string, string> {
  const artifacts = K3S_ARTIFACTS[version];
  return {
    K3S_INSTALL_SHA256: artifacts?.installer ?? '',
    K3S_SHA256_AMD64: artifacts?.binary.amd64 ?? '',
    K3S_SHA256_ARM64: artifacts?.binary.arm64 ?? '',
  };
}
