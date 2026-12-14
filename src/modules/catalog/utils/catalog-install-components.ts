import { POOLER_RESOURCES } from '../../applications/utils/db-pooler.core';
import { CatalogAppType } from '../enums/catalog-app-type.enum';
import {
  CatalogManifest,
  CatalogResources,
  CatalogScaling,
  CatalogVolume,
} from '../interfaces/catalog-manifest.interface';
import type { ResourceOverridesDto } from '../dto/resource-overrides.dto';
import type { TrialInstallNeed } from '../../sandbox/constants/sandbox-install-fit';
import { parseStorageQuantityToBytes } from '../../../common/utils/storage-quantity.util';
import { isOptionOn, poolerChoice } from './catalog-options.util';

export interface InstallComponent {
  resources?: CatalogResources;
  replicas: number;
  /** Flui's own (the pooler): the database's resource overrides never apply to it. */
  fixed?: boolean;
  volumes: CatalogVolume[];
}

/** The size a volume gets when the manifest names none, as the install writes it. */
export const DEFAULT_CATALOG_VOLUME_SIZE = '1Gi';

const replicasOf = (scaling?: CatalogScaling): number =>
  scaling?.horizontal?.enabled ? (scaling.horizontal.min ?? 1) : 1;

/** Components an install will create, with what each declares, option-gated ones only when on. */
export function installComponents(
  manifest: CatalogManifest,
  options: Record<string, boolean>,
): InstallComponent[] {
  if (manifest.spec.type === CatalogAppType.COMPOSED) {
    const spec = manifest.spec;
    return spec.components
      .filter((c) => {
        const opt = c.when?.option;
        return !opt || isOptionOn(spec, options, opt);
      })
      .map((c) => ({
        resources: c.resources,
        replicas: replicasOf(c.scaling),
        volumes: c.volumes ?? [],
      }));
  }
  const spec = manifest.spec;
  const pooler = poolerChoice(spec, options)
    ? [{ resources: POOLER_RESOURCES, replicas: 1, fixed: true, volumes: [] }]
    : [];
  return [
    {
      resources: spec.resources,
      replicas: replicasOf(spec.scaling),
      volumes: spec.volumes ?? [],
    },
    ...pooler,
  ];
}

/**
 * What an install asks of a guest's trial space. Overrides count only for a
 * non-composed app, as the install applies them.
 */
export function trialInstallNeed(
  name: string,
  manifest: CatalogManifest,
  options: Record<string, boolean>,
  resourceOverrides?: ResourceOverridesDto,
): TrialInstallNeed {
  const overrides =
    manifest.spec.type === CatalogAppType.COMPOSED
      ? undefined
      : resourceOverrides;
  const components = installComponents(manifest, options);
  let copies = 0;
  let memoryFloor = 0;
  for (const c of components) {
    const own = c.fixed ? undefined : overrides;
    const replicas = own?.replicas ?? c.replicas;
    const request = own?.memory?.request ?? c.resources?.requests?.memory;
    copies += replicas;
    memoryFloor += parseStorageQuantityToBytes(request) * replicas;
  }
  return {
    name,
    copies,
    memoryFloor,
    volumes: components.flatMap((c) =>
      c.volumes.map((v) => ({
        name: v.name,
        size: v.size ?? DEFAULT_CATALOG_VOLUME_SIZE,
      })),
    ),
  };
}
