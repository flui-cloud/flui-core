import { NodeSizeDto } from '../../dto/node-size.dto';
import { addressPrices, withAddress } from './address-prices';

const row = (location: string, net: string) => ({
  location,
  price_hourly: { net: '0.0008', gross: '0.001' },
  price_monthly: { net, gross: net },
});

const size = {
  prices: [{ location: 'fsn1' }, { location: 'ash' }],
} as NodeSizeDto;

describe('the public address of a server on Hetzner', () => {
  const prices = addressPrices({
    primary_ips: [
      { type: 'ipv6', prices: [row('fsn1', '0')] },
      { type: 'ipv4', prices: [row('fsn1', '0.50')] },
    ],
  } as never);

  it('costs what Hetzner lists for it there', () => {
    expect(withAddress(size, prices).prices[0].extras).toEqual({
      address: { net: '0.5', gross: '0.5' },
    });
  });

  it('is charged at an unknown price where the list says nothing', () => {
    expect(withAddress(size, prices).prices[1].extras).toEqual({
      address: null,
    });
  });
});
