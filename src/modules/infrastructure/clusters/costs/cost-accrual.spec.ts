import { accrueNode, NodeRate, nodeAmount } from './cost-accrual';

const rate = (hourlyNet: number, monthlyNet: number | null) =>
  ({
    hourlyNet,
    monthlyNet,
    hourlyGross: null,
    monthlyGross: null,
  }) as NodeRate;

describe('what a server costs over a number of hours', () => {
  it.each([
    [
      'a whole month at the monthly price, though its hours add up to less',
      730,
      0.027,
      20,
      true,
      20,
    ],
    ['no more than the monthly price', 700, 0.0088, 5.49, true, 5.49],
    ['a part of the month by the hour', 100, 0.027, 20, true, 2.7],
    [
      'every hour where the provider has no cap',
      730,
      0.0206,
      11.44,
      false,
      15.038,
    ],
    [
      'every hour where no monthly price is known',
      730,
      0.0206,
      null,
      true,
      15.038,
    ],
  ])('is %s', (_what, hours, hourly, monthly, caps, net) => {
    expect(nodeAmount(rate(hourly, monthly), hours, caps).net).toBeCloseTo(
      net,
      6,
    );
  });
});

describe('a server that ran a whole short month', () => {
  it('costs the monthly price, as many hours as the month has', () => {
    const month = {
      start: new Date('2026-02-01T00:00:00Z'),
      end: new Date('2026-03-01T00:00:00Z'),
      hours: 672,
    };
    const { spent } = accrueNode(
      { startedAt: new Date('2026-01-10T00:00:00Z') },
      rate(0.027, 20),
      month as never,
      new Date('2026-03-05T00:00:00Z'),
      true,
    );
    expect(spent.net).toBe(20);
  });
});
