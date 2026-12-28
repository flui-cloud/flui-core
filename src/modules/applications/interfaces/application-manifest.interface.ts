/**
 * The Application manifest (kind: Application) contract lives in the published
 * `@flui-cloud/spec` package — the single source of truth. Re-exported here so
 * existing imports keep working; do not re-declare the shape locally.
 */
import type { ApplicationManifest as PublishedManifest } from '@flui-cloud/spec';
import type { InitStep } from '../utils/application-init.util';

/** With `init`, until the package has it. */
export type ApplicationManifest = PublishedManifest & { init?: InitStep[] };

export type {
  ApplicationManifestEnvVar,
  ApplicationManifestResources,
  ApplicationManifestHealthcheck,
  ApplicationManifestScaling,
  ApplicationManifestDomain,
  ApplicationManifestVolume,
} from '@flui-cloud/spec';
