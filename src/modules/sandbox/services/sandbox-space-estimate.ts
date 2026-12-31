import {
  PriceRow,
  monthlyPrice,
} from '../../providers/pricing/server-price.core';

/** The smallest server a first Flui runs on: its database, sign-in and monitoring included. */
export const FLUI_ITSELF = { cores: 2, memoryGb: 4 } as const;

/** The part of a provider's server type this estimate reads. */
export interface SizeOffer {
  name: string;
  cores: number;
  memory: number;
  disk: number;
  architecture: 'x86' | 'arm';
  bareMetal: boolean;
  supportsHourlyBilling: boolean;
  deprecated?: boolean;
  prices: PriceRow[];
}

export interface EstimateNeeds {
  cores: number;
  memoryGb: number;
  apps: { cores: number; memoryGb: number };
}

/** Where an estimate's price comes from: the provider's catalogue read now, or a price list kept in Flui. */
export type EstimateSource = 'catalogue' | 'list';

export interface EstimateOption {
  provider: string;
  serverType: string;
  cores: number;
  memoryGb: number;
  diskGb: number;
  location: string;
  monthlyNet: number;
}

/**
 * What a guest's applications would need on a Flui of their own: Flui itself
 * on one server, plus what their applications ask for, rounded up to whole
 * cores and gigabytes.
 */
export function estimateNeeds(
  appCoresMilli: number,
  appMemoryMi: number,
): EstimateNeeds {
  const apps = {
    cores: Math.round(appCoresMilli) / 1000,
    memoryGb: Math.round((appMemoryMi / 1024) * 10) / 10,
  };
  return {
    cores: Math.ceil(FLUI_ITSELF.cores + apps.cores),
    memoryGb: Math.ceil(FLUI_ITSELF.memoryGb + apps.memoryGb),
    apps,
  };
}

/**
 * The cheapest server type of one provider that holds the needs: x86, billed
 * by the hour, not a dedicated machine, still offered, with a known price.
 * Null when nothing fits or no price is known: an estimate never guesses.
 */
export function cheapestFit(
  provider: string,
  offers: readonly SizeOffer[],
  needs: Pick<EstimateNeeds, 'cores' | 'memoryGb'>,
): EstimateOption | null {
  let best: EstimateOption | null = null;
  for (const offer of offers) {
    if (
      offer.architecture !== 'x86' ||
      offer.bareMetal ||
      !offer.supportsHourlyBilling ||
      offer.deprecated ||
      offer.cores < needs.cores ||
      offer.memory < needs.memoryGb
    ) {
      continue;
    }
    for (const price of offer.prices ?? []) {
      const monthly = monthlyPrice(
        { prices: [price], disk: offer.disk },
        price.location,
      )?.total;
      if (!monthly) continue;
      if (!best || monthly < best.monthlyNet) {
        best = {
          provider,
          serverType: offer.name,
          cores: offer.cores,
          memoryGb: offer.memory,
          diskGb: offer.disk,
          location: price.location,
          monthlyNet: Math.round(monthly * 100) / 100,
        };
      }
    }
  }
  return best;
}

/** A server type from a price list Flui keeps, in the shape the estimate reads. */
export function offerFromList(type: {
  id: string;
  cpu: number;
  memory: number;
  disk: number;
  available: boolean;
  pricing?: { monthly: number };
}): SizeOffer {
  return {
    name: type.id,
    cores: type.cpu,
    memory: Math.round(type.memory / 1024),
    disk: Math.round(type.disk / 1024),
    architecture: 'x86',
    bareMetal: false,
    supportsHourlyBilling: true,
    deprecated: !type.available,
    prices: type.pricing
      ? [{ location: '', priceMonthly: { net: String(type.pricing.monthly) } }]
      : [],
  };
}
