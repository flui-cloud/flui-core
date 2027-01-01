import { CostRatesService } from './cost-rates.service';
import { ModuleCallError } from '../../../providers/module-host/module-error';

const at = (location: string, net: string) => ({
  name: 'small',
  prices: [{ location, priceHourly: { net, gross: net } }],
});

function rates(getNodeSizes: jest.Mock) {
  return new CostRatesService(
    {
      getSupportedProviders: () => ['hetzner'],
      getProvider: () => ({ getNodeSizes }),
    } as never,
    {} as never,
  );
}

describe('the rates of a machine', () => {
  it('asks the provider only for the place the machine is in', async () => {
    const sizes = jest.fn(async (_live: boolean, place?: string) => [
      at(place ?? 'everywhere', '0.02'),
    ]);
    const service = rates(sizes);
    const rate = await service.nodeRate('hetzner', 'small', 'westeurope', null);
    await service.nodeRate('hetzner', 'small', 'westeurope', null);
    expect(rate?.hourlyNet).toBe(0.02);
    expect(sizes.mock.calls).toEqual([[false, 'westeurope']]);
  });

  it('asks for every place when the provider no longer knows this one', async () => {
    const sizes = jest.fn(async (_live: boolean, place?: string) => {
      if (place)
        throw new ModuleCallError({
          code: 'invalid_request',
          message: 'No such place.',
        });
      return [at('westeurope', '0.03')];
    });
    const rate = await rates(sizes).nodeRate('hetzner', 'small', 'old', null);
    expect(rate?.hourlyNet).toBe(0.03);
  });

  it('does not repeat a price list that just failed', async () => {
    const sizes = jest.fn().mockRejectedValue(new Error('too slow'));
    const service = rates(sizes);
    await expect(
      Promise.all([
        service.nodeRate('hetzner', 'small', 'westeurope', null),
        service.nodeRate('hetzner', 'small', 'westeurope', null),
      ]),
    ).resolves.toEqual([null, null]);
    await service.nodeRate('hetzner', 'small', 'westeurope', null);
    expect(sizes).toHaveBeenCalledTimes(1);
  });
});
