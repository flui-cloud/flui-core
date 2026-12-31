import { NodeSizeDto } from '../dto/node-size.dto';
import { ModulePrices } from './module-prices';

const setup = (billing: object | undefined, answer: () => Promise<unknown>) => {
  const call = jest.fn(answer);
  const module = { descriptor: { id: 'north', name: 'North', billing }, call };
  return { call, prices: new ModulePrices(module as never) };
};
const bothBilled = {
  currency: 'USD',
  addressBilled: true,
  systemDiskBilled: true,
};
const eur = (net: string) => ({ net, currency: 'USD' });

describe('what a place charges beside a server', () => {
  it('is nothing, and is not asked, where the price of the server covers all', async () => {
    const t = setup({ currency: 'EUR' }, async () => ({}));
    expect(await t.prices.extras('west')).toBeUndefined();
    expect(t.call).not.toHaveBeenCalled();
  });

  it('is the monthly price of an address, and its hours only without one', async () => {
    const monthly = setup({ addressBilled: true }, async () => ({
      addressPerHour: eur('0.0008'),
      addressPerMonth: { ...eur('0.5'), gross: '0.6' },
    }));
    expect(await monthly.prices.extras('west')).toEqual({
      address: { net: '0.5', gross: '0.6' },
    });
    const hourly = setup(bothBilled, async () => ({
      addressPerHour: eur('0.005'),
      volumePerGbMonth: eur('0.1'),
    }));
    expect(await hourly.prices.extras('west')).toEqual({
      address: { net: '3.65', gross: '3.65' },
      diskPerGb: { net: '0.1', gross: '0.1' },
    });
  });

  it('is unknown, not free, when it is charged and cannot be read', async () => {
    const unknown = { address: null, diskPerGb: null };
    const silent = setup(bothBilled, async () => ({}));
    expect(await silent.prices.extras('west')).toEqual(unknown);
    const down = setup(bothBilled, async () => {
      throw new Error('down');
    });
    expect(await down.prices.extras('west')).toEqual(unknown);
    await down.prices.extras('west');
    expect(down.call).toHaveBeenCalledTimes(2);
  });

  it('is asked once for each place, whatever the sizes', async () => {
    const t = setup(bothBilled, async () => ({ addressPerHour: eur('0.01') }));
    const size = { prices: [{ location: 'west' }, { location: 'east' }] };
    const sizes = await t.prices.completing([
      size,
      size,
    ] as never as NodeSizeDto[]);
    expect(t.call).toHaveBeenCalledTimes(2);
    expect(sizes[1].prices[1].extras?.address?.net).toBe('7.3');
  });
});
