/** One entry of Scaleway's public product catalogue, as far as a price needs it. */
export interface ScalewayCatalogueProduct {
  sku?: string;
  product?: string;
  status?: string;
  price?: { retail_price?: { units?: number; nanos?: number } };
  unit_of_measure?: { unit?: string; size?: number };
}

const INSTANCE_SKU = '/instance/server/';

/**
 * Hourly list prices of the instance types on sale in one zone, read from
 * Scaleway's public product catalogue. The instance API answers without an
 * account too, but with every price at zero; the catalogue is where the
 * prices are when the installation holds no Scaleway credentials.
 */
export function hourlyPricesOf(
  products: readonly ScalewayCatalogueProduct[],
): Map<string, number> {
  const prices = new Map<string, number>();
  for (const p of products) {
    if (!p.product || p.status !== 'general_availability') continue;
    if (!p.sku?.startsWith(INSTANCE_SKU)) continue;
    if (p.unit_of_measure?.unit !== 'hour') continue;
    if ((p.unit_of_measure.size ?? 1) !== 1) continue;
    const retail = p.price?.retail_price;
    const hourly = (retail?.units ?? 0) + (retail?.nanos ?? 0) / 1e9;
    if (hourly > 0) prices.set(p.product, hourly);
  }
  return prices;
}

/** The type's own price when the instance API gave one, otherwise the catalogue's. */
export function hourlyPriceOf(
  type: { name: string; hourly_price?: number | null },
  catalogue: ReadonlyMap<string, number> | undefined,
): number | undefined {
  if (typeof type.hourly_price === 'number' && type.hourly_price > 0) {
    return type.hourly_price;
  }
  return catalogue?.get(type.name);
}
