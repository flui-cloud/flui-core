import type { NodeSizeDto, PriceExtrasDto } from '../dto/node-size.dto';

/** An average month: 365 days over 12. */
export const HOURS_A_MONTH = 730;

const number = (value: string | null | undefined): number | null => {
  const parsed = value ? Number.parseFloat(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

/** What a catalogue says of one place, as much of it as it does. */
export interface PriceRow {
  location: string;
  priceHourly?: { net?: string };
  priceMonthly?: { net?: string };
  extras?: PriceExtrasDto;
}

/** What a server costs in one place, without VAT, in the currency of its provider. */
export interface ServerPrice {
  server: number;
  /** 0 where the price of the server covers it. */
  disk: number;
  address: number;
  total: number;
  /** The same total for one hour; null where the server is sold by the month only. */
  hourly: number | null;
}

/** `fr-par-2` in `fr-par`, `eu-west-par-a` in `EU-WEST-PAR`: a zone is priced as its region. */
export function priceIn<T extends PriceRow>(
  prices: T[] | undefined,
  location: string | null | undefined,
): T | undefined {
  if (!location) return prices?.[0];
  const wanted = location.toLowerCase();
  return (
    prices?.find((p) => p.location.toLowerCase() === wanted) ??
    prices?.find((p) => wanted.startsWith(`${p.location.toLowerCase()}-`))
  );
}

/**
 * The whole server for a month: itself, its system disk and its public
 * address. Null when any of them is charged and its price is not known, so
 * that nobody reads a total that leaves something out. A server at zero is one
 * the provider gave no price for.
 */
export function monthlyPrice(
  size: { prices?: PriceRow[]; disk?: number },
  location?: string | null,
  diskGb: number = size.disk ?? 0,
): ServerPrice | null {
  const price = priceIn(size.prices, location);
  const hourly = number(price?.priceHourly?.net);
  const server =
    number(price?.priceMonthly?.net) ??
    (hourly === null ? null : hourly * HOURS_A_MONTH);
  const { address, diskPerGb } = price?.extras ?? {};
  const addressNet = address === undefined ? 0 : number(address?.net);
  const perGb = diskPerGb === undefined ? 0 : number(diskPerGb?.net);
  if (!server || addressNet === null || perGb === null) return null;
  const disk = perGb * diskGb;
  return {
    server,
    disk,
    address: addressNet,
    total: server + disk + addressNet,
    hourly: hourly && hourly + (disk + addressNet) / HOURS_A_MONTH,
  };
}

/**
 * The prices could not be read this time, or the ones of something charged
 * beside the server. Only for a provider that has prices.
 */
export function lacksPrices(sizes: Pick<NodeSizeDto, 'prices'>[]): boolean {
  const prices = sizes.flatMap((size) => size.prices ?? []);
  return (
    (sizes.length > 0 && !prices.length) ||
    prices.some(
      ({ extras }) => extras?.address === null || extras?.diskPerGb === null,
    )
  );
}

/** Cheapest first; without a price, the smallest first. */
export function byPrice(location?: string | null) {
  return (a: NodeSizeDto, b: NodeSizeDto): number => {
    const [one, other] = [a, b].map((s) => monthlyPrice(s, location)?.total);
    if (one !== undefined && other !== undefined) return one - other;
    if (one !== undefined || other !== undefined)
      return one === undefined ? 1 : -1;
    return a.cores - b.cores || a.memory - b.memory;
  };
}
