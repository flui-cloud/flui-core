import {
  DnsRecordInfo,
  DnsRecordType,
} from '../../providers/interfaces/dns-provider.interface';
import {
  EndpointRecordClaim,
  groupRecords,
  ownAddresses,
  recordFqdn,
  selectClusterRecords,
} from './dns-release.core';

const labelled = (clusterId: string) => ({
  'managed-by': 'flui-cloud',
  'flui-cluster-id': clusterId,
});

const record = (over: Partial<DnsRecordInfo>): DnsRecordInfo => ({
  recordId: over.recordId ?? `r-${over.name}`,
  zoneId: 'pz-1',
  name: over.name ?? 'app',
  type: over.type ?? DnsRecordType.A,
  value: over.value ?? '10.0.0.1',
  ttl: 300,
  labels: over.labels,
});

const claim = (over: Partial<EndpointRecordClaim>): EndpointRecordClaim => ({
  endpointId: over.endpointId ?? 'ep-1',
  name: over.name ?? 'shop',
  type: over.type ?? DnsRecordType.A,
  value: over.value ?? '10.0.0.1',
});

const own = new Set(['10.0.0.1', '10.0.0.2']);

describe('the addresses that are a cluster’s own', () => {
  it('gathers the measured ingress, the master and every node', () => {
    const addresses = ownAddresses({
      masterIpAddress: '10.0.0.1',
      metadata: {
        ingressAddresses: {
          addresses: ['10.0.0.5'],
          measuredAt: '2026-12-01T00:00:00Z',
        },
      },
      nodes: [{ ipAddress: '10.0.0.2' }, { ipAddress: null }],
    });

    expect([...addresses].sort()).toEqual(['10.0.0.1', '10.0.0.2', '10.0.0.5']);
  });
});

describe('the records a cluster has to withdraw from a zone', () => {
  it('takes every record labelled with the cluster and leaves the wildcard to its own check', () => {
    const selection = selectClusterRecords({
      clusterId: 'c-1',
      clusterName: 'control',
      records: [
        record({ name: 'grafana', labels: labelled('c-1') }),
        record({ name: '*.control', labels: labelled('c-1') }),
        record({ name: 'other', labels: labelled('c-2') }),
        record({ name: 'hand-made' }),
      ],
      claims: [],
      own,
    });

    expect(selection.withdraw.map((r) => r.name)).toEqual(['grafana']);
    expect(selection.kept).toEqual([]);
  });

  it('takes a record an application address wrote while it still answers with the cluster', () => {
    const selection = selectClusterRecords({
      clusterId: 'c-1',
      clusterName: 'control',
      records: [
        record({ name: 'shop', value: '10.0.0.1' }),
        record({ name: 'shop', value: '10.0.0.2', recordId: 'r-shop-2' }),
      ],
      claims: [claim({ endpointId: 'ep-shop' })],
      own,
    });

    expect(selection.withdraw.map((r) => r.recordId).sort()).toEqual([
      'r-shop',
      'r-shop-2',
    ]);
    expect(selection.claimed.map((c) => c.endpointId)).toEqual(['ep-shop']);
  });

  it('keeps a name somebody pointed elsewhere since', () => {
    const selection = selectClusterRecords({
      clusterId: 'c-1',
      clusterName: 'control',
      records: [record({ name: 'shop', value: '203.0.113.9' })],
      claims: [claim({})],
      own,
    });

    expect(selection.withdraw).toEqual([]);
    expect(selection.claimed).toEqual([]);
    expect(selection.kept).toEqual([
      { name: 'shop', type: DnsRecordType.A, values: ['203.0.113.9'] },
    ]);
  });

  it('takes a non-address record only while it holds the value Flui wrote', () => {
    const records = [
      record({
        name: 'docs',
        type: DnsRecordType.CNAME,
        value: 'edge.example.net',
      }),
    ];

    const same = selectClusterRecords({
      clusterId: 'c-1',
      clusterName: 'control',
      records,
      claims: [
        claim({
          name: 'docs',
          type: DnsRecordType.CNAME,
          value: 'edge.example.net',
        }),
      ],
      own,
    });
    const changed = selectClusterRecords({
      clusterId: 'c-1',
      clusterName: 'control',
      records,
      claims: [
        claim({
          name: 'docs',
          type: DnsRecordType.CNAME,
          value: 'old.example.net',
        }),
      ],
      own,
    });

    expect(same.withdraw).toHaveLength(1);
    expect(changed.withdraw).toEqual([]);
    expect(changed.kept).toHaveLength(1);
  });

  it('takes a claimed record that carries the cluster label whatever it answers with', () => {
    const selection = selectClusterRecords({
      clusterId: 'c-1',
      clusterName: 'control',
      records: [
        record({ name: 'shop', value: '203.0.113.9', labels: labelled('c-1') }),
      ],
      claims: [claim({})],
      own,
    });

    expect(selection.withdraw).toHaveLength(1);
    expect(selection.claimed).toHaveLength(1);
    expect(selection.kept).toEqual([]);
  });

  it('ignores a claim whose record is already gone', () => {
    const selection = selectClusterRecords({
      clusterId: 'c-1',
      clusterName: 'control',
      records: [],
      claims: [claim({})],
      own,
    });

    expect(selection).toEqual({ withdraw: [], claimed: [], kept: [] });
  });
});

describe('records as people read them', () => {
  it('names the apex after the zone', () => {
    expect(recordFqdn('@', 'example.com')).toBe('example.com');
    expect(recordFqdn('shop', 'example.com')).toBe('shop.example.com');
  });

  it('shows one line per name and type with every value', () => {
    expect(
      groupRecords(
        [
          record({ name: 'shop', value: '10.0.0.1' }),
          record({ name: 'shop', value: '10.0.0.2', recordId: 'r-2' }),
          record({
            name: 'shop',
            type: DnsRecordType.AAAA,
            value: '::1',
            recordId: 'r-3',
          }),
        ],
        'example.com',
      ),
    ).toEqual([
      { fqdn: 'shop.example.com', type: 'A', values: ['10.0.0.1', '10.0.0.2'] },
      { fqdn: 'shop.example.com', type: 'AAAA', values: ['::1'] },
    ]);
  });
});
