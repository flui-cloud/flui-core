import { placementOf } from '../../../../src/modules/backups/utils/destination-placement.util';
import type { StorageBackendProvider } from '../../../../src/modules/storage/enums/storage-backend-provider.enum';

/**
 * The loaded records carry the platform backup of the lost installation. When
 * every place it writes to is at the provider this one runs on, its next run is
 * refused; saying so here beats finding out from a failed run.
 */
export function platformPlacementWarning(
  controlProvider: string | null | undefined,
  rows: string[],
): string | null {
  const parsed = rows.map((row) => {
    const [policyId, provider, accepted] = row.split('|');
    return {
      policyId,
      placement: placementOf(
        controlProvider,
        provider as StorageBackendProvider,
      ),
      accepted: accepted === 'true',
    };
  });
  if (parsed.length === 0) return null;
  if (parsed.some((r) => r.placement !== 'same-provider')) return null;
  const refused = parsed.find((r) => !r.accepted);
  if (!refused) return null;
  return (
    `The platform backup writes only to ${controlProvider}, the provider this installation now runs on, so its next run is refused until you choose: ` +
    `add a destination on another provider (flui provider connect <provider>, then flui backup quick-setup), ` +
    `or keep it there with flui backup policy accept-same-provider ${refused.policyId}`
  );
}
