import { money } from '../../infrastructure/clusters/costs/provider-billing';
import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';
import { storageFacts } from '../../storage/utils/storage-kinds';

export interface StorageListPrice {
  centsPerGbMonth: number;
  /** Named wherever an estimate uses it, so a stale figure can be recognised. */
  source: string;
}

/**
 * Published prices Flui applies when nothing more specific is known. Dated,
 * because a list price is a fact about one day; a person who pays something
 * else sets it on the destination.
 */
const LIST_PRICES: Partial<Record<StorageBackendProvider, StorageListPrice>> = {
  [StorageBackendProvider.SCALEWAY_OBJECT_STORAGE]: {
    centsPerGbMonth: 1.606,
    source:
      'Scaleway Object Storage, Standard Multi-AZ: €0.01606 per GB per month (list price of 27 Sep 2026)',
  },
};

export function listPriceFor(
  provider: StorageBackendProvider | string,
): StorageListPrice | null {
  return LIST_PRICES[provider as StorageBackendProvider] ?? null;
}

/** What the storage of a module costs for so much data, by its own price list. */
export function moduleStorageCost(
  provider: string,
  dataGb: number,
  region?: string,
): {
  centsPerMonth: number | null;
  unavailableReason?: string;
  pricingSource: string;
} | null {
  const price = storageFacts(provider)?.price;
  const perGb = price?.perGbMonth[region ?? price.defaultRegion];
  if (!price || !perGb) return null;
  const { currency, source: pricingSource } = price;
  const monthly = dataGb * Number(perGb);
  if (currency === 'EUR') {
    return { centsPerMonth: Math.round(monthly * 100), pricingSource };
  }
  return {
    centsPerMonth: null,
    unavailableReason: `About ${money(monthly, currency, 2)} a month at list prices. Flui does not convert ${currency} to EUR.`,
    pricingSource,
  };
}
