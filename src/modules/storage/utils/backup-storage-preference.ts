import { StorageBackendProvider } from '../enums/storage-backend-provider.enum';
import { cloudFamilyOfStorage } from './storage-cloud-family';
import { addedStorageKinds } from './storage-kinds';

/**
 * Candidate backup destinations in preference order. A candidate is only
 * eligible if it is NOT on the cluster's own cloud — a backup that dies with
 * the provider it protects against is not a backup.
 */
export const BACKUP_STORAGE_PREFERENCE: readonly StorageBackendProvider[] = [
  StorageBackendProvider.SCALEWAY_OBJECT_STORAGE,
  StorageBackendProvider.OVH_OBJECT_STORAGE,
];

export function offClusterStorage(
  clusterProvider: string | null | undefined,
): StorageBackendProvider[] {
  const clusterFamily = (clusterProvider ?? '').toLowerCase();
  return [...BACKUP_STORAGE_PREFERENCE, ...addedStorageKinds()].filter(
    (p) => cloudFamilyOfStorage(p) !== clusterFamily,
  );
}
