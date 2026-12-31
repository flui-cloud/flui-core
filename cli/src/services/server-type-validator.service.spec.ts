jest.mock('chalk', () => ({ __esModule: true, default: {} }));

import type { NodeSizeDto } from '../../../src/modules/providers/dto/node-size.dto';
import { ServerTypeValidatorService } from './server-type-validator.service';

const row = (location: string, net: string, extras = {}) => ({
  location,
  priceHourly: { net: '0.01', gross: '0.0122' },
  priceMonthly: { net, gross: String(Number(net) * 1.22) },
  extras,
});

const type = (over: Partial<NodeSizeDto> = {}) =>
  ({
    disk: 40,
    prices: [
      row('fsn1', '6', { address: { net: '0.5', gross: '0.61' } }),
      row('hel1', '4'),
    ],
    locations: [{ name: 'fsn1' }, { name: 'hel1' }],
    ...over,
  }) as NodeSizeDto;

const prices = new ServerTypeValidatorService();

describe('what a server type costs in the CLI', () => {
  it('is the whole server without VAT, in the region asked', () => {
    expect(prices.priceLabel(type(), 'fsn1')).toBe('€6.50');
  });

  it('is that of the cheapest region that sells it when none is asked', () => {
    const availability = [
      { location: 'fsn1', available: true, deprecated: false },
      { location: 'hel1', available: false, deprecated: false },
    ];
    expect(prices.priceLabel(type())).toBe('€4.00');
    expect(prices.priceLabel(type({ availability }))).toBe('€6.50');
  });

  it('is unknown rather than partial', () => {
    const dear = type({ prices: [row('fsn1', '6', { address: null })] });
    expect(prices.priceLabel(dear)).toBeNull();
    expect(prices.priceLabel(type({ prices: [row('fsn1', '0')] }))).toBeNull();
  });
});
