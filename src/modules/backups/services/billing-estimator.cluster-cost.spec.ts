jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  CoreV1Api: class {},
  Exec: class {},
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));

import { BillingEstimatorService } from './billing-estimator.service';

function build(
  billing: Record<string, unknown>,
  runRate = {},
  read?: () => Promise<never>,
) {
  const response = {
    priced: true,
    clusterId: 'c1',
    provider: 'aws',
    currency: 'EUR',
    monthToDate: {
      nodes: [
        { nodeId: 'n1', currentServerType: 'small', status: 'active' },
        { nodeId: 'n2', currentServerType: 'large', status: 'active' },
        { nodeId: 'gone', currentServerType: 'large', status: 'terminated' },
      ],
    },
    runRate: {
      monthlyGross: '30.50',
      activeNodes: 2,
      unpricedItems: 0,
      nodes: [
        { nodeId: 'n1', serverType: 'small', monthlyGross: '10.00' },
        { nodeId: 'n2', serverType: 'large', monthlyGross: '20.00' },
      ],
      ...runRate,
    },
    ...billing,
  };
  const none = {} as never;
  return new BillingEstimatorService(
    { findOne: async () => ({ id: 'c1' }) } as never,
    { find: async () => [{ id: 'n1', metadata: {} }] } as never,
    none,
    none,
    { getClusterBilling: read ?? (async () => response) } as never,
    none,
    none,
    none,
  ).estimateClusterMonthlyCost('c1');
}

describe('the estimated monthly cost of a cluster', () => {
  it('is read for any priced provider, in cents, node by node', async () => {
    const estimate = await build({});
    expect(estimate.clusterMonthlyCents).toBe(3050);
    expect(estimate.unavailableReason).toBeUndefined();
    expect(estimate.nodeBreakdown.map((n) => n.cents)).toEqual([1000, 2000]);
  });

  it('is unknown, not zero, without a price list', async () => {
    const estimate = await build({ priced: false }, { monthlyGross: '0.00' });
    expect(estimate.clusterMonthlyCents).toBeNull();
    expect(estimate.providerEstimate).toBeUndefined();
    expect(estimate.unavailableReason).toContain('no price list');
    expect(estimate.nodeBreakdown[0].cents).toBeNull();
  });

  it('is unknown rather than partial', async () => {
    const estimate = await build({}, { unpricedItems: 1 });
    expect(estimate.clusterMonthlyCents).toBeNull();
    expect(estimate.providerEstimate).toBeUndefined();
    expect(estimate.unavailableReason).toContain('no known price');
  });

  it('is unknown when no running server is recorded', async () => {
    const estimate = await build(
      {},
      { activeNodes: 0, monthlyGross: '0.00', nodes: [] },
    );
    expect(estimate.clusterMonthlyCents).toBeNull();
    expect(estimate.providerEstimate).toBeUndefined();
  });

  it('never passes another currency off as euros', async () => {
    const estimate = await build({ currency: 'USD' });
    expect(estimate.clusterMonthlyCents).toBeNull();
    expect(estimate.providerEstimate).toEqual({
      monthlyCents: 3050,
      currency: 'USD',
    });
    expect(estimate.unavailableReason).toContain('$30.50');
    expect(estimate.nodeBreakdown.map((n) => n.cents)).toEqual([null, null]);
  });

  it('lists a running server without a price instead of leaving it out', async () => {
    const estimate = await build(
      {},
      {
        unpricedItems: 1,
        nodes: [{ nodeId: 'n3', serverType: 'unlisted', monthlyGross: null }],
      },
    );
    expect(estimate.nodeBreakdown).toEqual([
      {
        nodeId: 'n3',
        type: 'unlisted',
        cents: null,
        unavailableReason: 'This server has no known price.',
      },
    ]);
  });

  it('says whether the figure carries VAT', async () => {
    const vat = { included: false, ratePercent: null };
    expect((await build({ vat })).vat).toEqual(vat);
  });

  it('keeps the detail of a failure out of the reason', async () => {
    const estimate = await build({}, {}, async () => {
      throw new Error('relation does not exist');
    });
    expect(estimate.unavailableReason).toBe(
      'The price of this cluster could not be read. Try again later.',
    );
  });
});
