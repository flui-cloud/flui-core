jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ClusterDnsReleaseService } from './cluster-dns-release.service';
import {
  DnsRecordInfo,
  DnsRecordType,
} from '../../providers/interfaces/dns-provider.interface';
import { ClusterStatus } from '../../infrastructure/clusters/entities/cluster.entity';

const zone = {
  id: 'zone-1',
  zoneName: 'example.com',
  providerZoneId: 'pz-1',
  dnsProvider: 'hetzner',
};

const labels = (clusterId: string) => ({
  'managed-by': 'flui-cloud',
  'flui-cluster-id': clusterId,
});

const rec = (
  name: string,
  value: string,
  over: Partial<DnsRecordInfo> = {},
): DnsRecordInfo => ({
  recordId: `r-${name}-${value}`,
  zoneId: 'pz-1',
  type: DnsRecordType.A,
  name,
  value,
  ttl: 300,
  ...over,
});

const cluster = (over: Record<string, unknown> = {}) =>
  ({
    id: 'c-1',
    name: 'control',
    clusterType: 'control',
    status: ClusterStatus.READY,
    masterIpAddress: '10.0.0.1',
    metadata: {},
    nodes: [],
    deletedAt: null,
    ...over,
  }) as never;

interface Setup {
  records?: DnsRecordInfo[];
  listFails?: boolean;
  assignments?: Array<Record<string, unknown>>;
  endpoints?: Array<Record<string, unknown>>;
  wildcard?: 'published' | 'absent' | 'foreign' | 'unknown';
  deleteFails?: string[];
}

function build(setup: Setup = {}) {
  const provider = {
    listRecords: jest.fn(async () => {
      if (setup.listFails) throw new Error('zone unreadable');
      return setup.records ?? [];
    }),
    deleteRecord: jest.fn(async (_zone: string, recordId: string) => {
      if (setup.deleteFails?.includes(recordId)) throw new Error('refused');
    }),
  };
  const zoneReconciliation = {
    inspectClusterWildcard: jest.fn(async () => ({
      fqdn: '*.control.example.com',
      status: setup.wildcard ?? 'absent',
      actualValue: setup.wildcard === 'foreign' ? '203.0.113.9' : '10.0.0.1',
    })),
    retractClusterWildcardRecord: jest.fn(async () => ({
      fqdn: '*.control.example.com',
      status: 'absent',
      actualValue: null,
    })),
    fanOutDeleteToReplicas: jest.fn(async () => undefined),
  };
  const endpoints = {
    find: jest.fn(async () => setup.endpoints ?? []),
    update: jest.fn(async () => undefined),
  };
  const service = new ClusterDnsReleaseService(
    { find: jest.fn(async () => [zone]) } as never,
    { find: jest.fn(async () => setup.assignments ?? []) } as never,
    endpoints as never,
    { getDnsProviderOrFail: jest.fn(() => provider) } as never,
    zoneReconciliation as never,
  );
  return { service, provider, zoneReconciliation, endpoints };
}

const assignment = (clusterId = 'c-1') => ({
  id: `a-${clusterId}`,
  clusterId,
  dnsZoneId: 'zone-1',
  dnsZone: zone,
  cluster: { id: clusterId, name: 'control', masterIpAddress: '10.0.0.1' },
});

const endpoint = (fqdn: string, over: Record<string, unknown> = {}) => ({
  id: `ep-${fqdn}`,
  clusterId: 'c-1',
  fqdn,
  dnsRecordId: 'r-x',
  dnsRecordType: DnsRecordType.A,
  dnsRecordValue: '10.0.0.1',
  clusterDnsZone: { dnsZoneId: 'zone-1' },
  ...over,
});

describe('ClusterDnsReleaseService.plan', () => {
  it('lists the wildcard, the labelled records and the addresses applications wrote', async () => {
    const h = build({
      wildcard: 'published',
      assignments: [assignment()],
      records: [
        rec('*.control', '10.0.0.1', { labels: labels('c-1') }),
        rec('grafana', '10.0.0.1', { labels: labels('c-1') }),
        rec('shop', '10.0.0.1'),
        rec('blog', '203.0.113.9'),
      ],
      endpoints: [
        endpoint('shop.example.com'),
        endpoint('blog.example.com', { id: 'ep-blog' }),
      ],
    });

    const [plan] = await h.service.plan([cluster()]);

    expect(plan.gone).toBe(false);
    expect(plan.zones).toHaveLength(1);
    const z = plan.zones[0];
    expect(z.assigned).toBe(true);
    expect(z.wildcard?.status).toBe('published');
    expect(z.withdraw.map((r) => r.fqdn).sort()).toEqual([
      'grafana.example.com',
      'shop.example.com',
    ]);
    expect(z.kept).toEqual([
      {
        fqdn: 'blog.example.com',
        type: 'A',
        values: ['203.0.113.9'],
        reason: 'points_elsewhere',
      },
    ]);
  });

  it('reads the zone once and hands the records to the wildcard check', async () => {
    const h = build({ assignments: [assignment()] });

    await h.service.plan([cluster()]);

    expect(h.provider.listRecords).toHaveBeenCalledTimes(1);
    expect(h.zoneReconciliation.inspectClusterWildcard).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a-c-1' }),
      zone,
      [],
    );
  });

  it('reports only what is still provably a gone cluster’s own', async () => {
    const h = build({
      wildcard: 'foreign',
      assignments: [assignment('c-old')],
      records: [
        rec('grafana', '10.9.9.9', { labels: labels('c-old') }),
        rec('blog', '203.0.113.9'),
      ],
      endpoints: [
        endpoint('blog.example.com', {
          clusterId: 'c-old',
          dnsRecordValue: '10.9.9.9',
        }),
      ],
    });

    const [plan] = await h.service.plan([
      cluster({ id: 'c-old', status: ClusterStatus.DELETED }),
    ]);

    expect(plan.gone).toBe(true);
    expect(plan.zones[0].wildcard).toBeNull();
    expect(plan.zones[0].withdraw.map((r) => r.fqdn)).toEqual([
      'grafana.example.com',
    ]);
    expect(plan.zones[0].kept).toEqual([]);
  });

  it('leaves out a gone cluster with nothing left in the zone', async () => {
    const h = build({
      records: [rec('blog', '203.0.113.9')],
    });

    const [plan] = await h.service.plan([
      cluster({ id: 'c-old', status: ClusterStatus.LOST }),
    ]);

    expect(plan.zones).toEqual([]);
  });

  it('says when a zone it was assigned to cannot be read', async () => {
    const h = build({ listFails: true, assignments: [assignment()] });

    const [plan] = await h.service.plan([cluster()]);

    expect(plan.zones[0].error).toBe('zone unreadable');
    expect(plan.zones[0].wildcard).toBeNull();
  });
});

describe('ClusterDnsReleaseService.release', () => {
  it('withdraws the wildcard and the records, then forgets them on the addresses', async () => {
    const h = build({
      wildcard: 'published',
      assignments: [assignment()],
      records: [
        rec('grafana', '10.0.0.1', { labels: labels('c-1') }),
        rec('shop', '10.0.0.1'),
      ],
      endpoints: [endpoint('shop.example.com', { id: 'ep-shop' })],
    });

    const outcome = await h.service.release([cluster()]);

    expect(
      h.zoneReconciliation.retractClusterWildcardRecord,
    ).toHaveBeenCalled();
    expect(h.provider.deleteRecord).toHaveBeenCalledWith(
      'pz-1',
      'r-grafana-10.0.0.1',
    );
    expect(h.provider.deleteRecord).toHaveBeenCalledWith(
      'pz-1',
      'r-shop-10.0.0.1',
    );
    expect(h.zoneReconciliation.fanOutDeleteToReplicas).toHaveBeenCalledWith(
      zone,
      'shop',
      'A',
    );
    expect(h.endpoints.update).toHaveBeenCalledWith(
      { id: expect.anything() },
      { dnsRecordId: null, dnsRecordValue: null },
    );
    expect(outcome.withdrawn.map((r) => r.fqdn).sort()).toEqual([
      '*.control.example.com',
      'grafana.example.com',
      'shop.example.com',
    ]);
    expect(outcome.failed).toEqual([]);
  });

  it('keeps going past a record the provider refuses and keeps that address’s claim', async () => {
    const h = build({
      assignments: [assignment()],
      records: [
        rec('grafana', '10.0.0.1', { labels: labels('c-1') }),
        rec('shop', '10.0.0.1'),
      ],
      endpoints: [endpoint('shop.example.com', { id: 'ep-shop' })],
      deleteFails: ['r-shop-10.0.0.1'],
    });

    const outcome = await h.service.release([cluster()]);

    expect(outcome.withdrawn.map((r) => r.fqdn)).toEqual([
      'grafana.example.com',
    ]);
    expect(outcome.failed).toEqual([
      { fqdn: 'shop.example.com', type: 'A', error: 'refused' },
    ]);
    expect(h.endpoints.update).not.toHaveBeenCalled();
  });

  it('leaves a wildcard somebody pointed elsewhere and says so', async () => {
    const h = build({ wildcard: 'foreign', assignments: [assignment()] });

    const outcome = await h.service.release([cluster()]);

    expect(
      h.zoneReconciliation.retractClusterWildcardRecord,
    ).not.toHaveBeenCalled();
    expect(outcome.kept).toEqual([
      {
        fqdn: '*.control.example.com',
        type: 'A',
        values: ['203.0.113.9'],
        reason: 'points_elsewhere',
      },
    ]);
  });

  it('reports a zone it could not read as a failure, without touching it', async () => {
    const h = build({ listFails: true, assignments: [assignment()] });

    const outcome = await h.service.release([cluster()]);

    expect(outcome.failed).toEqual([
      { fqdn: 'example.com', type: null, error: 'zone unreadable' },
    ]);
    expect(h.provider.deleteRecord).not.toHaveBeenCalled();
  });

  it('only reads the zone it was asked about', async () => {
    const h = build({ assignments: [assignment()] });
    const zones = (h.service as unknown as { zones: { find: jest.Mock } })
      .zones;

    await h.service.release([cluster()], { zoneId: 'zone-1' });

    expect(zones.find).toHaveBeenCalledWith({ where: { id: 'zone-1' } });
  });
});
