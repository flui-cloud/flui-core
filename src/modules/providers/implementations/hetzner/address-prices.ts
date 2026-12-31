import type { NodeSizeDto, PriceDetailDto } from '../../dto/node-size.dto';
import type { GetPricing200ResponsePricing } from './generated';

/** What the public address of a server costs in a month, by location. */
export function addressPrices(
  pricing: Pick<GetPricing200ResponsePricing, 'primary_ips'>,
): Map<string, PriceDetailDto> {
  const ipv4 = pricing.primary_ips?.find((kind) => kind.type === 'ipv4');
  return new Map(
    (ipv4?.prices ?? []).map(({ location, price_monthly: { net, gross } }) => [
      location,
      { net: String(Number(net)), gross: String(Number(gross)) },
    ]),
  );
}

/** Without a price to read, the address is charged all the same. */
export function withAddress(
  size: NodeSizeDto,
  prices: Map<string, PriceDetailDto>,
): NodeSizeDto {
  return {
    ...size,
    prices: size.prices.map((price) => ({
      ...price,
      extras: { address: prices.get(price.location) ?? null },
    })),
  };
}
