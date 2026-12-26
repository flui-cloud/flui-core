jest.mock('@kubernetes/client-node', () => ({}));

import { ScalingController } from './scaling.controller';
import { floorClause, purchaseClause } from './scaling-consequence';

describe('what a person approving a purchase reads', () => {
  const build = (proposed: object, facts: object | null) => {
    const order = jest.fn().mockResolvedValue({
      shapes: [{ shape: 'cx33', facts }],
    });
    const controller = new ScalingController(
      { get: jest.fn().mockResolvedValue({ regions: ['nbg1'] }) } as never,
      {} as never,
      { order } as never,
      {} as never,
      { proposedPurchase: jest.fn().mockResolvedValue(proposed) } as never,
      {} as never,
    );
    return { controller, order };
  };
  const cx33 = {
    shape: 'cx33',
    region: 'fsn1',
    hourlyEur: 0.0144,
    saw: '2 apps with nowhere to run.',
    did: 'Would add a cx33 in fsn1.',
  };

  it('is one machine and its list price, in the region it is bought in', async () => {
    const { controller, order } = build(cx33, { monthlyEur: 8.99 });
    await expect(controller.nextPurchase('g')).resolves.toEqual({
      server: 'cx33',
      region: 'fsn1',
      price: '€8.99 a month (€0.0144/h)',
      reason: '2 apps with nowhere to run.',
    });
    expect(order.mock.calls[0][0].regions).toEqual(['fsn1']);
  });

  it('says a price is not known instead of inventing one', async () => {
    const { controller } = build({ ...cx33, hourlyEur: null }, null);
    await expect(controller.nextPurchase('g')).resolves.toMatchObject({
      server: 'cx33',
      price: null,
    });
  });

  it('says why when there is nothing to buy', async () => {
    const { controller } = build(
      { shape: null, region: null, hourlyEur: null, saw: '', did: 'Nothing.' },
      null,
    );
    await expect(controller.nextPurchase('g')).resolves.toEqual({
      server: null,
      region: null,
      price: null,
      reason: 'Nothing.',
    });
  });

  it('names the machine in the request itself', () => {
    expect(purchaseClause({ shape: 'cx33', region: 'fsn1' })).toBe(
      'a cx33 in fsn1',
    );
    expect(purchaseClause(undefined)).toBeUndefined();
    expect(purchaseClause({ shape: 3 })).toBeUndefined();
    expect(floorClause({ min: 2 })).toBe('to 2');
    expect(floorClause({ min: '2' })).toBeUndefined();
  });
});
