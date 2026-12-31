import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';
import { cloudFamilyOfStorage } from '../../storage/utils/storage-cloud-family';

/**
 * Where a destination sits against the cluster it protects. `unknown` is an
 * S3 endpoint Flui cannot place (MinIO, generic S3).
 */
export type DestinationPlacement = 'off-provider' | 'same-provider' | 'unknown';

export const SAME_PROVIDER_FLAG = '--same-provider';

export function placementOf(
  clusterProvider: string | null | undefined,
  destinationProvider: StorageBackendProvider,
  destinationEndpoint?: string | null,
): DestinationPlacement {
  const family = cloudFamilyOfStorage(destinationProvider, destinationEndpoint);
  const own = (clusterProvider ?? '').toLowerCase();
  if (!family || !own) return 'unknown';
  return family === own ? 'same-provider' : 'off-provider';
}

// Only the storage type stops a platform run. A bucket placed by its endpoint
// was accepted by earlier releases, so it is reported and keeps running.
export function placedByStorageType(
  controlProvider: string | null | undefined,
  destinationProvider: StorageBackendProvider,
): boolean {
  return placementOf(controlProvider, destinationProvider) === 'same-provider';
}
