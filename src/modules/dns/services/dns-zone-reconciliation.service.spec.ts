// Pulled in transitively and ship ESM that jest won't parse; unused on this path.
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import {
  DnsZoneReconciliationService,
  clusterWildcardRecord,
  sandboxWildcardRecord,
} from './dns-zone-reconciliation.service';
import {
  DnsRecordInfo,
  DnsRecordType,
} from '../../providers/interfaces/dns-provider.interface';

/**
 * A cluster publishes every one of its applications at
 * `<slug>.<cluster>.<zone>`, always at the same address. One wildcard record
 * covers all of them — including the ones that do not exist yet, which is the
 * whole point: a name that already resolves needs no propagation, and that
 * minute was landing on the screen with the link to the application on it.
 */

const zone = {
  id: 'zone-1',
  zoneName: 'dawit.blog',
  providerZoneId: 'pz-1',
  dnsProvider: 'hetzner',
  recordTtlSeconds: 300,
} as never;

const assignment = (over: Partial<{ name: string; ip: string | null }> = {}) =>
  ({
    id: 'assignment-1',
    cluster: {
      name: over.name ?? 'control-cluster',
      masterIpAddress: 'ip' in over ? over.ip : '109.123.252.6',
    },
    endpoints: [],
  }) as never;

/** An installation that never configured a sandbox subdomain — today's default. */
const sandboxOff = {
  isEnabled: () => false,
  label: () => 'demo',
  sandboxClusterId: () => null,
  ownsCluster: () => false,
} as never;

/** One that did, on the cluster the assignments below belong to. */
const sandboxOn = (label = 'demo') =>
  ({
    isEnabled: () => true,
    label: () => label,
    sandboxClusterId: () => 'c-sandbox',
    ownsCluster: (clusterId: string) => clusterId === 'c-sandbox',
  }) as never;

describe('the record a cluster needs on its zone', () => {
  it('covers every application the cluster will ever publish', () => {
    expect(clusterWildcardRecord(assignment(), zone)).toEqual({
      name: '*.control-cluster',
      type: DnsRecordType.A,
      value: '109.123.252.6',
      values: ['109.123.252.6'],
      ttl: 300,
    });
  });

  it('points at every node that takes traffic once they have been measured, with a short TTL', () => {
    const record = clusterWildcardRecord(
      {
        id: 'assignment-1',
        cluster: {
          name: 'control-cluster',
          masterIpAddress: '109.123.252.6',
          metadata: {
            ingressAddresses: {
              addresses: ['109.123.252.6', '109.123.252.7'],
              measuredAt: '2026-10-03T10:00:00Z',
            },
          },
        },
        endpoints: [],
      } as never,
      zone,
    );
    expect(record).toMatchObject({
      values: ['109.123.252.6', '109.123.252.7'],
      ttl: 60,
    });
  });

  /**
   * Scoped to the cluster's own subdomain, never the zone root: a zone shared
   * with a website and a mail server must be untouched outside `*.<cluster>`.
   */
  it('never reaches outside the cluster’s own subdomain', () => {
    const record = clusterWildcardRecord(assignment({ name: 'prod' }), zone);
    expect(record?.name).toBe('*.prod');
    expect(record?.name).not.toBe('*');
  });

  it('is nothing at all until the cluster has an address', () => {
    expect(clusterWildcardRecord(assignment({ ip: null }), zone)).toBeNull();
  });
});

describe('DnsZoneReconciliationService.ensureClusterWildcardRecord', () => {
  const build = (records: DnsRecordInfo[]) => {
    const createRecord = jest.fn().mockResolvedValue({});
    const updateRecord = jest.fn().mockResolvedValue({});
    const setRecordValues = jest.fn().mockResolvedValue([]);
    const provider = {
      listRecords: jest.fn().mockResolvedValue(records),
      createRecord,
      updateRecord,
      setRecordValues,
    };
    const service = new DnsZoneReconciliationService(
      null as never,
      null as never,
      null as never,
      {
        getDnsProviderOrFail: () => provider,
        forZoneOrFail: () => provider,
      } as never,
      sandboxOff,
    );
    return { service, createRecord, updateRecord, setRecordValues };
  };

  const existing = (value: string): DnsRecordInfo => ({
    recordId: 'r-1',
    zoneId: 'pz-1',
    type: DnsRecordType.A,
    name: '*.control-cluster',
    value,
    ttl: 300,
  });

  it('publishes the wildcard when the zone does not have one', async () => {
    const { service, setRecordValues } = build([]);

    await expect(
      service.ensureClusterWildcardRecord(assignment(), zone),
    ).resolves.toMatchObject({
      status: 'published',
      fqdn: '*.control-cluster.dawit.blog',
      hostnamePattern: '<application>.control-cluster.dawit.blog',
    });
    expect(setRecordValues).toHaveBeenCalledWith(
      expect.objectContaining({
        name: '*.control-cluster',
        values: ['109.123.252.6'],
      }),
    );
  });

  it('does nothing when it is already there and right', async () => {
    const { service, createRecord, updateRecord } = build([
      existing('109.123.252.6'),
    ]);

    await expect(
      service.ensureClusterWildcardRecord(assignment(), zone),
    ).resolves.toMatchObject({ status: 'published' });
    expect(createRecord).not.toHaveBeenCalled();
    expect(updateRecord).not.toHaveBeenCalled();
  });

  /**
   * A wildcard pointing somewhere else is somebody's decision. Taking it over
   * would silently redirect whatever it was serving — and the applications on
   * this cluster lose nothing, because the endpoint reconciliation goes on
   * writing their own records when the wildcard does not match.
   */
  it('leaves a wildcard that points somewhere else alone', async () => {
    const { service, createRecord, updateRecord } = build([
      existing('203.0.113.9'),
    ]);

    await expect(
      service.ensureClusterWildcardRecord(assignment(), zone),
    ).resolves.toMatchObject({
      status: 'foreign',
      actualValue: '203.0.113.9',
      expectedValue: '109.123.252.6',
    });
    expect(createRecord).not.toHaveBeenCalled();
    expect(updateRecord).not.toHaveBeenCalled();
  });

  it('does nothing for a cluster with no address yet', async () => {
    const { service, createRecord } = build([]);

    await expect(
      service.ensureClusterWildcardRecord(assignment({ ip: null }), zone),
    ).resolves.toMatchObject({ status: 'unavailable' });
    expect(createRecord).not.toHaveBeenCalled();
  });
});

describe('the record the sandbox subdomain needs on its zone', () => {
  it('covers every application every guest will ever deploy', () => {
    expect(sandboxWildcardRecord(assignment(), zone, 'demo')).toEqual({
      name: '*.demo',
      type: DnsRecordType.A,
      value: '109.123.252.6',
      ttl: 300,
    });
  });

  it('is named after the label, not after the cluster', () => {
    expect(sandboxWildcardRecord(assignment(), zone, 'try')?.name).toBe(
      '*.try',
    );
  });

  it('is nothing at all until the cluster has an address', () => {
    expect(
      sandboxWildcardRecord(assignment({ ip: null }), zone, 'demo'),
    ).toBeNull();
  });

  it('is nothing at all for a label that is not a hostname label', () => {
    expect(sandboxWildcardRecord(assignment(), zone, 'not a label')).toBeNull();
  });
});

describe('DnsZoneReconciliationService.ensureWildcardRecord', () => {
  const build = (records: DnsRecordInfo[]) => {
    const createRecord = jest.fn().mockResolvedValue({});
    const service = new DnsZoneReconciliationService(
      null as never,
      null as never,
      null as never,
      {
        forZoneOrFail: () => ({
          listRecords: jest.fn().mockResolvedValue(records),
          createRecord,
        }),
      } as never,
      sandboxOff,
    );
    return { service, createRecord };
  };

  const wanted = {
    name: '*.demo',
    type: DnsRecordType.A,
    value: '109.123.252.6',
    ttl: 300,
  };

  it('publishes the record when the zone has none', async () => {
    const { service, createRecord } = build([]);

    await expect(service.ensureWildcardRecord(zone, wanted)).resolves.toBe(
      'published',
    );
    expect(createRecord).toHaveBeenCalledWith(
      expect.objectContaining({ name: '*.demo', value: '109.123.252.6' }),
    );
  });

  it('writes nothing when the record is already what it should be', async () => {
    const { service, createRecord } = build([
      {
        recordId: 'r-1',
        zoneId: 'pz-1',
        type: DnsRecordType.A,
        name: '*.demo',
        value: '109.123.252.6',
        ttl: 300,
      },
    ]);

    await expect(service.ensureWildcardRecord(zone, wanted)).resolves.toBe(
      'present',
    );
    expect(createRecord).not.toHaveBeenCalled();
  });

  /**
   * A wildcard already pointing somewhere else is somebody's decision. Taking
   * it over would silently redirect whatever it was serving.
   */
  it('leaves a record that points somewhere else alone', async () => {
    const { service, createRecord } = build([
      {
        recordId: 'r-1',
        zoneId: 'pz-1',
        type: DnsRecordType.A,
        name: '*.demo',
        value: '203.0.113.9',
        ttl: 300,
      },
    ]);

    await expect(service.ensureWildcardRecord(zone, wanted)).resolves.toBe(
      'foreign',
    );
    expect(createRecord).not.toHaveBeenCalled();
  });
});

describe('DnsZoneReconciliationService.buildExpectation', () => {
  const build = (assignments: unknown[], sandbox = sandboxOff) =>
    new DnsZoneReconciliationService(
      null as never,
      null as never,
      { find: jest.fn().mockResolvedValue(assignments) } as never,
      null as never,
      sandbox,
    );

  /**
   * The sweep deletes any A record pointing at a cluster master IP that no
   * endpoint claims. Without the wildcard in the expected set, that is exactly
   * what the wildcard is — so the reconciler would delete the record every
   * application on the cluster resolves through.
   */
  it('expects the wildcard, so the orphan sweep cannot delete it', async () => {
    const plan = await build([assignment()]).buildExpectation(zone);

    expect(plan.expected).toContainEqual({
      name: '*.control-cluster',
      type: DnsRecordType.A,
      value: '109.123.252.6',
      values: ['109.123.252.6'],
      ttl: 300,
    });
  });

  /**
   * `*.demo` is an A record pointing at a cluster master IP that no endpoint
   * claims — the exact definition of the orphan the sweep deletes. Left out of
   * the expected set it would be removed on the next reconcile, and every guest
   * application on the installation would stop resolving until the next tenancy
   * was provisioned.
   */
  it('expects the sandbox subdomain wildcard too, on the cluster that has one', async () => {
    const plan = await build(
      [{ ...(assignment() as object), clusterId: 'c-sandbox' }],
      sandboxOn(),
    ).buildExpectation(zone);

    expect(plan.expected).toContainEqual({
      name: '*.demo',
      type: DnsRecordType.A,
      value: '109.123.252.6',
      ttl: 300,
    });
  });

  it('expects nothing of the sort when the installation configured none', async () => {
    const plan = await build([
      { ...(assignment() as object), clusterId: 'c-sandbox' },
    ]).buildExpectation(zone);

    expect(plan.expected.map((r) => r.name)).not.toContain('*.demo');
  });

  /**
   * The label describes one cluster's applications. Publishing it for a second
   * cluster sharing the zone would point a guest's visitors at a machine that
   * never heard of them.
   */
  it('does not expect it on a cluster the sandbox does not run on', async () => {
    const plan = await build(
      [{ ...(assignment({ name: 'workload' }) as object), clusterId: 'c-x' }],
      sandboxOn(),
    ).buildExpectation(zone);

    expect(plan.expected.map((r) => r.name)).not.toContain('*.demo');
  });

  it('expects one wildcard per cluster sharing the zone', async () => {
    const plan = await build([
      assignment({ name: 'control-cluster' }),
      assignment({ name: 'workload-cluster', ip: '203.0.113.4' }),
    ]).buildExpectation(zone);

    expect(plan.expected.filter((r) => r.name.startsWith('*.'))).toHaveLength(
      2,
    );
  });
});

/**
 * What the admin screen reads. It is a live provider call rather than a stored
 * flag on purpose: this is the screen somebody opens *to find out* whether the
 * record is there, and a record removed by hand must not keep showing as
 * published.
 */
describe('DnsZoneReconciliationService.inspectClusterWildcard', () => {
  const build = (listRecords: jest.Mock) => {
    const createRecord = jest.fn();
    const service = new DnsZoneReconciliationService(
      null as never,
      null as never,
      null as never,
      {
        getDnsProviderOrFail: () => ({ listRecords, createRecord }),
        forZoneOrFail: () => ({ listRecords, createRecord }),
      } as never,
      sandboxOff,
    );
    return { service, createRecord };
  };

  it('reports the record and what it covers, in words', async () => {
    const { service, createRecord } = build(jest.fn().mockResolvedValue([]));

    const state = await service.inspectClusterWildcard(assignment(), zone);

    expect(state).toEqual({
      status: 'absent',
      fqdn: '*.control-cluster.dawit.blog',
      hostnamePattern: '<application>.control-cluster.dawit.blog',
      expectedValue: '109.123.252.6',
      actualValue: null,
    });
    // Looking must never publish.
    expect(createRecord).not.toHaveBeenCalled();
  });

  it('says unknown, not absent, when the provider cannot be read', async () => {
    const { service } = build(jest.fn().mockRejectedValue(new Error('429')));

    const state = await service.inspectClusterWildcard(assignment(), zone);

    // The difference matters: "absent" invites a button, "unknown" does not.
    expect(state.status).toBe('unknown');
    expect(state.fqdn).toBe('*.control-cluster.dawit.blog');
  });

  it('has nothing to report before the cluster has an address', async () => {
    const { service } = build(jest.fn().mockResolvedValue([]));

    expect(
      await service.inspectClusterWildcard(assignment({ ip: null }), zone),
    ).toMatchObject({ status: 'unavailable', fqdn: null });
  });
});

/**
 * A lost cluster's `*.<cluster>` kept answering with the address of a machine
 * that was off: every name under it black-holed. Measured after rebuilding
 * workload-cluster-2 — the application's own record moved, the wildcard did
 * not, because withdrawal only existed on the delete path and a lost cluster is
 * never deleted.
 */
describe('DnsZoneReconciliationService.retractClusterWildcardRecord', () => {
  const zone = {
    zoneName: 'example.com',
    providerZoneId: 'pz-1',
    dnsProvider: 'hetzner',
    recordTtlSeconds: 300,
  } as never;

  const assignment = (ip: string | null = '10.0.0.1') =>
    ({
      id: 'a-1',
      clusterId: 'c-1',
      cluster: { name: 'workload-lost', masterIpAddress: ip },
    }) as never;

  function build(existing: { value: string } | null) {
    const provider = {
      listRecords: jest.fn(async () =>
        existing
          ? [
              {
                recordId: 'r-1',
                name: '*.workload-lost',
                type: 'A',
                value: existing.value,
              },
            ]
          : [],
      ),
      deleteRecord: jest.fn(async () => undefined),
    };
    const service = Object.create(
      DnsZoneReconciliationService.prototype,
    ) as DnsZoneReconciliationService;
    const r = service as unknown as Record<string, unknown>;
    r.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    r.dnsProviderFactory = {
      getDnsProviderOrFail: jest.fn(() => provider),
      forZoneOrFail: jest.fn(() => provider),
    };
    const fanOut = jest.fn(async () => undefined);
    r.fanOutDeleteToReplicas = fanOut;
    return { service, provider, fanOut };
  }

  it('withdraws the record it published itself', async () => {
    const h = build({ value: '10.0.0.1' });

    const state = await h.service.retractClusterWildcardRecord(
      assignment(),
      zone,
    );

    expect(h.provider.deleteRecord).toHaveBeenCalledWith('pz-1', 'r-1');
    expect(state.status).toBe('absent');
  });

  it('withdraws it from the zone replicas too', async () => {
    const h = build({ value: '10.0.0.1' });

    await h.service.retractClusterWildcardRecord(assignment(), zone);

    expect(h.fanOut).toHaveBeenCalledWith(zone, '*.workload-lost', 'A');
  });

  it('leaves a name someone else pointed elsewhere', async () => {
    // `foreign` is a decision somebody made; withdrawing it would take down
    // whatever they aimed it at.
    const h = build({ value: '203.0.113.9' });

    const state = await h.service.retractClusterWildcardRecord(
      assignment(),
      zone,
    );

    expect(h.provider.deleteRecord).not.toHaveBeenCalled();
    expect(h.fanOut).not.toHaveBeenCalled();
    expect(state.status).toBe('foreign');
  });

  it('does nothing when there is no record to withdraw', async () => {
    const h = build(null);

    await h.service.retractClusterWildcardRecord(assignment(), zone);

    expect(h.provider.deleteRecord).not.toHaveBeenCalled();
  });

  it('does not guess when the cluster has no address of its own', async () => {
    const h = build({ value: '10.0.0.1' });

    const state = await h.service.retractClusterWildcardRecord(
      assignment(null),
      zone,
    );

    expect(h.provider.deleteRecord).not.toHaveBeenCalled();
    expect(state.status).toBe('unavailable');
  });
});
