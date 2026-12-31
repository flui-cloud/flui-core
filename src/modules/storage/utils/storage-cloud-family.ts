import { StorageBackendProvider } from '../enums/storage-backend-provider.enum';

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
  const host = hostOf(endpoint);
  if (!host) return null;
  const found = ENDPOINT_FAMILIES.find(
    ([suffix]) => host === suffix || host.endsWith(`.${suffix}`),
  );
  return found?.[1] ?? null;
}

function hostOf(endpoint?: string | null): string | null {
  const value = endpoint?.trim();
  if (!value) return null;
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`);
    return url.hostname.replace(/\.$/, '') || null;
  } catch {
    return null;
  }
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
