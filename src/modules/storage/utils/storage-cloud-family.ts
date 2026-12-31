import { StorageBackendProvider } from '../enums/storage-backend-provider.enum';
import { s3DialectOf, s3EndpointHostname } from './s3-dialect';

const ENDPOINT_FAMILIES: ReadonlyArray<readonly [string, string]> = [
  ['amazonaws.com', 'aws'],
  ['amazonaws.com.cn', 'aws'],
  ['amazonaws.eu', 'aws'],
  ['scw.cloud', familyOf(StorageBackendProvider.SCALEWAY_OBJECT_STORAGE)],
  ['cloud.ovh.net', familyOf(StorageBackendProvider.OVH_OBJECT_STORAGE)],
  [
    'your-objectstorage.com',
    familyOf(StorageBackendProvider.HETZNER_OBJECT_STORAGE),
  ],
];

/**
 * The cloud a backup destination physically sits on, as a lowercase family name
 * comparable with `ClusterEntity.provider`. A generic target is placed by its
 * endpoint host; `null` means it is opaque: Flui cannot tell where it is
 * hosted, so it cannot promise the backup survives the loss of the cluster's
 * own provider.
 */
export function cloudFamilyOfStorage(
  provider: StorageBackendProvider,
  endpoint?: string | null,
): string | null {
  return familyOf(provider) ?? familyOfEndpoint(endpoint);
}

export function familyOfEndpoint(endpoint?: string | null): string | null {
  const host = s3EndpointHostname(endpoint);
  if (!host) return null;
  const dialect = s3DialectOf(endpoint);
  if (dialect) return dialect.family;
  const found = ENDPOINT_FAMILIES.find(
    ([suffix]) => host === suffix || host.endsWith(`.${suffix}`),
  );
  return found?.[1] ?? null;
}

function familyOf(provider: StorageBackendProvider): string | null {
  switch (provider) {
    case StorageBackendProvider.SCALEWAY_OBJECT_STORAGE:
      return 'scaleway';
    case StorageBackendProvider.HETZNER_OBJECT_STORAGE:
      return 'hetzner';
    case StorageBackendProvider.OVH_OBJECT_STORAGE:
      return 'ovh';
    default:
      return null;
  }
}
