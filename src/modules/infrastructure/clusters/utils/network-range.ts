import { BadRequestException } from '@nestjs/common';
import {
  CLUSTER_RESERVED_CIDRS,
  DEFAULT_MANAGEMENT_POOL,
  cidrsOverlap,
  ipv4CidrsOnly,
} from '../../networking/wireguard-address-pool';

interface Prefixes {
  minPrefix: number;
  maxPrefix: number;
}

const within = (wanted: number, allowed?: Prefixes | null) =>
  allowed
    ? Math.min(Math.max(wanted, allowed.minPrefix), allowed.maxPrefix)
    : wanted;

/** The first range of a new network that touches none of these, nor the ones every cluster uses inside. */
export function freeNetworkRange(
  taken: readonly (string | null | undefined)[],
  allowed?: Prefixes | null,
): string {
  const prefix = Math.max(16, within(16, allowed));
  const busy = [
    ...ipv4CidrsOnly(taken),
    ...CLUSTER_RESERVED_CIDRS,
    process.env.FLUI_WG_POOL || DEFAULT_MANAGEMENT_POOL,
  ];
  for (let second = 1; second < 256; second++) {
    const range = `10.${second}.0.0/${prefix}`;
    if (!busy.some((one) => cidrsOverlap(one, range))) return range;
  }
  throw new BadRequestException(
    'Every private range Flui could use is taken. Create a network yourself and choose it.',
  );
}

/** Where the servers go inside a network: room for 250 of them, or what the provider allows. */
export function subnetRangeIn(
  network: string,
  allowed?: Prefixes | null,
): string {
  const [base, prefix] = network.split('/');
  return `${base}/${Math.max(within(24, allowed), Number(prefix))}`;
}
