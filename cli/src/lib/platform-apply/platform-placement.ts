import {
  placementOf,
  placedByStorageType,
} from '../../../../src/modules/backups/utils/destination-placement.util';
import type { StorageBackendProvider } from '../../../../src/modules/storage/enums/storage-backend-provider.enum';

/**
 * The loaded records carry the platform backup of the lost installation. When
 * every place it writes to is at the provider this one runs on, saying so here
 * beats finding out from a failed run or from losing that provider.
 */
export function platformPlacementWarning(
  controlProvider: string | null | undefined,
  rows: string[],
): string | null {
  const parsed = rows.map((row) => {
    const [policyId, provider, accepted, endpoint] = row.split('|');
    const storage = provider as StorageBackendProvider;
    return {
      policyId,
      placement: placementOf(controlProvider, storage, endpoint),
      refused: placedByStorageType(controlProvider, storage),
      accepted: accepted === 'true',
    };
  });
  if (parsed.length === 0) return null;
  if (parsed.some((r) => r.placement !== 'same-provider')) return null;
  const open = parsed.filter((r) => !r.accepted);
  const named = open.find((r) => r.refused) ?? open[0];
  if (!named) return null;
  const outcome = named.refused
    ? 'so its next run is refused until you choose'
    : 'so losing that provider loses every copy: choose where it should be';
  return (
    `The platform backup writes only to ${controlProvider}, the provider this installation now runs on, ${outcome}: ` +
    `add a destination on another provider (flui provider connect <provider>, then flui backup quick-setup), ` +
    `or keep it there with flui backup policy accept-same-provider ${named.policyId}`
  );
}
