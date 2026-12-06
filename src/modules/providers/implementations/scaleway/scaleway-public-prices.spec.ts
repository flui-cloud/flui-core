import { hourlyPriceOf, hourlyPricesOf } from './scaleway-public-prices';

const product = (over: Record<string, unknown>) => ({
  sku: '/instance/server/dev1_m/fr-par-1',
  product: 'DEV1-M',
  status: 'general_availability',
  price: { retail_price: { currency_code: 'EUR', units: 0, nanos: 20196000 } },
  unit_of_measure: { unit: 'hour', size: 1 },
  ...over,
});

describe('Scaleway public prices', () => {
  it('reads the hourly price of each instance type on sale', () => {
    const prices = hourlyPricesOf([
      product({}),
      product({
        sku: '/instance/server/play2_nano/fr-par-1',
        product: 'PLAY2-NANO',
        price: { retail_price: { units: 0, nanos: 27540000 } },
      }),
    ]);
    expect(prices.get('DEV1-M')).toBeCloseTo(0.020196);
    expect(prices.get('PLAY2-NANO')).toBeCloseTo(0.02754);
  });

  it('leaves out what is retired, free, not an instance or not hourly', () => {
    const prices = hourlyPricesOf([
      product({ product: 'VC1-L', status: 'retired' }),
      product({ product: 'ZERO', price: { retail_price: { units: 0 } } }),
      product({ product: 'VOLUME', sku: '/block/sbs/fr-par-1' }),
      product({ product: 'MONTHLY', unit_of_measure: { unit: 'month' } }),
    ]);
    expect(prices.size).toBe(0);
  });

  it('prefers the instance API price, and takes the catalogue where it reads zero', () => {
    const catalogue = new Map([['DEV1-M', 0.0202]]);
    expect(
      hourlyPriceOf({ name: 'DEV1-M', hourly_price: 0.0198 }, catalogue),
    ).toBe(0.0198);
    expect(hourlyPriceOf({ name: 'DEV1-M', hourly_price: 0 }, catalogue)).toBe(
      0.0202,
    );
    expect(
      hourlyPriceOf({ name: 'GP1-S', hourly_price: 0 }, catalogue),
    ).toBeUndefined();
    expect(
      hourlyPriceOf({ name: 'DEV1-M', hourly_price: 0 }, undefined),
    ).toBeUndefined();
  });
});
