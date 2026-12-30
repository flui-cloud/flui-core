import { PlatformComponentKey } from '../constants/platform-update-components';

export interface PlatformReleaseEntry {
  version: string;
  publishedAt: string;
  /** bootstrap-scripts ref this release was cut against. */
  bootstrapRef: string;
  images: Record<PlatformComponentKey, string>;
  notes: string[];
  /** Database migrations the new API applies at start-up. */
  migrations: number;
  /**
   * True when the release changes the bootstrap manifests or scripts, not only
   * image tags. A planned update brings the manifests forward; the scripts
   * reach only servers built afterwards.
   */
  requiresBootstrap: boolean;
  /** Oldest installed version that may jump straight to this one. */
  minFrom?: string;
  /** Schema 2: K3s the release installs. Absent on schema-1 entries. */
  k3s?: { version: string };
  /** Schema 2: system component versions, keyed by component. */
  systemComponents?: Record<string, string>;
  /** Schema 2: bootstrap manifest sets the release changes. */
  manifestSets?: Array<'control' | 'workload' | 'common'>;
  /** Third-party images the release can put on a cluster, by tag and digest. */
  components?: { images: string[] };
  /** What the release fixes in security, one line each; present only on a security release. */
  security?: string[];
}

export interface PlatformReleaseManifest {
  schemaVersion: number;
  releases: PlatformReleaseEntry[];
}
