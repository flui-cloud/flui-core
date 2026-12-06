import { cheapestFit, estimateNeeds } from './sandbox-space-estimate';

const offer = (
  name: string,
  cores: number,
  memory: number,
  monthly: string,
  extra = {},
) => ({
  name,
  cores,
  memory,
  disk: 40,
  architecture: 'x86' as const,
  bareMetal: false,
  supportsHourlyBilling: true,
  prices: [{ location: 'fsn1', priceMonthly: { net: monthly } }],
  ...extra,
});

describe('the estimate of a guest’s own Flui', () => {
  it('adds what the applications ask for to what Flui itself needs, rounded up', () => {
    expect(estimateNeeds(350, 840)).toEqual({
      cores: 3,
      memoryGb: 5,
      apps: { cores: 0.35, memoryGb: 0.8 },
    });
    expect(estimateNeeds(0, 0)).toEqual({
      cores: 2,
      memoryGb: 4,
      apps: { cores: 0, memoryGb: 0 },
    });
  });

  it('picks the cheapest server that holds it, and never one it cannot price', () => {
    const offers = [
      offer('cx23', 2, 4, '6.70'),
      offer('cx33', 4, 8, '10.90'),
      offer('cpx32', 4, 8, '43.30'),
      offer('arm', 4, 8, '5.00', { architecture: 'arm' }),
      offer('dedicated', 8, 16, '4.00', { bareMetal: true }),
      offer('unpriced', 4, 8, ''),
    ];
    expect(cheapestFit('hetzner', offers, { cores: 3, memoryGb: 5 })).toEqual({
      provider: 'hetzner',
      serverType: 'cx33',
      cores: 4,
      memoryGb: 8,
      diskGb: 40,
      location: 'fsn1',
      monthlyNet: 10.9,
    });
    expect(
      cheapestFit('hetzner', offers, { cores: 32, memoryGb: 64 }),
    ).toBeNull();
  });
});
