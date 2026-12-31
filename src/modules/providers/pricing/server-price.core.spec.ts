import { NodeSizeDto, NodeSizePriceDto } from '../dto/node-size.dto';
import { byPrice, monthlyPrice, priceIn } from './server-price.core';

const net = (value: string) => ({ net: value, gross: value });

const size = (over: Partial<NodeSizePriceDto> = {}, more = {}) =>
  ({
    name: 'a',
    cores: 2,
    memory: 4,
    disk: 40,
    prices: [
      {
        location: 'EU-WEST',
        priceHourly: net('0.01'),
        priceMonthly: net('5.49'),
        ...over,
      },
    ],
    ...more,
  }) as unknown as NodeSizeDto;

describe('what a server costs in a month', () => {
  it('is its own price where nothing else is charged', () => {
    expect(monthlyPrice(size())).toEqual({
      server: 5.49,
      disk: 0,
      address: 0,
      total: 5.49,
      hourly: 0.01,
    });
  });

  it('says for one hour what it says for the month', () => {
    const extras = { address: { net: '0.73', gross: '0.73' } };
    expect(monthlyPrice(size({ extras }))?.hourly).toBeCloseTo(0.011);
  });

  it('is counted from the hours only where the provider has no monthly price', () => {
    expect(monthlyPrice(size({ priceMonthly: undefined }))?.total).toBeCloseTo(
      7.3,
    );
  });

  it('has its disk and its address in it where they are charged', () => {
    const extras = { address: net('0.5'), diskPerGb: net('0.1') };
    expect(monthlyPrice(size({ extras }))?.total).toBeCloseTo(9.99);
    expect(monthlyPrice(size({ extras }), null, 100)?.disk).toBeCloseTo(10);
  });

  it('is not known when something is charged and nobody says how much', () => {
    expect(monthlyPrice(size({ extras: { address: null } }))).toBeNull();
    expect(monthlyPrice(size({ extras: { diskPerGb: null } }))).toBeNull();
    expect(monthlyPrice(size({}, { prices: [] }))).toBeNull();
  });
});

describe('where a price is from', () => {
  it('is the place, or the region a zone is in', () => {
    const { prices } = size();
    expect(priceIn(prices, 'eu-west')).toBe(prices[0]);
    expect(priceIn(prices, 'eu-west-a')).toBe(prices[0]);
  });

  it('is never another place', () => {
    expect(priceIn(size().prices, 'us-east')).toBeUndefined();
  });
});

describe('the order of sizes', () => {
  it('is by price, and by how big they are where no price is known', () => {
    const cheap = size({ priceMonthly: net('1') });
    const dear = size({ priceMonthly: net('9') });
    const small = size({}, { prices: [] });
    const huge = size({}, { prices: [], cores: 384 });
    expect([huge, dear, small, cheap].sort(byPrice())).toEqual([
      cheap,
      dear,
      small,
      huge,
    ]);
  });
});
