jest.mock('@kubernetes/client-node', () => ({}));

import { ConflictException, NotFoundException } from '@nestjs/common';
import { ClusterDnsZoneService } from './cluster-dns-zone.service';

/**
 * Once an assignment row is gone nothing tells which records in the zone were
 * the cluster's, so unassigning withdraws them first.
 */
describe('ClusterDnsZoneService, unassigning a zone', () => {
  const assignment = {
    id: 'a-1',
    clusterId: 'c-1',
    dnsZoneId: 'zone-1',
    dnsZone: { id: 'zone-1', zoneName: 'example.com' },
    cluster: { id: 'c-1', name: 'control' },
  };

  function make(
    opts: {
      published?: Array<{ id: string; fqdn: string }>;
      release?: () => Promise<unknown>;
    } = {},
  ) {
    const service = Object.create(
      ClusterDnsZoneService.prototype,
    ) as ClusterDnsZoneService;
    const r = service as unknown as Record<string, unknown>;
    const order: string[] = [];
    const repo = {
      findOne: jest.fn(async () => assignment),
      find: jest.fn(async () => [assignment]),
      remove: jest.fn(async () => {
        order.push('remove');
      }),
    };
    const release = jest.fn(async () => {
      order.push('release');
      if (opts.release) return opts.release();
      return { withdrawn: [], failed: [], kept: [] };
    });
    r.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    r.clusterDnsZoneRepository = repo;
    r.appEndpointRepository = {
      find: jest.fn(async () => opts.published ?? []),
    };
    r.dnsRelease = { release };
    return { service, repo, release, order, logger: r.logger as never };
  }

  it('withdraws the cluster’s records in that zone before removing the assignment', async () => {
    const h = make();

    await h.service.removeAssignment('a-1', 'c-1');

    expect(h.release).toHaveBeenCalledWith([assignment.cluster], {
      zoneId: 'zone-1',
    });
    expect(h.order).toEqual(['release', 'remove']);
  });

  it('still removes the assignment when the provider does not answer', async () => {
    const h = make({
      release: async () => {
        throw new Error('provider timeout');
      },
    });

    await h.service.removeAssignment('a-1');

    expect(h.repo.remove).toHaveBeenCalledWith(assignment);
    expect((h.logger as { warn: jest.Mock }).warn.mock.calls[0][0]).toContain(
      'provider timeout',
    );
  });

  it('logs the records it could not withdraw and carries on', async () => {
    const h = make({
      release: async () => ({
        withdrawn: [],
        failed: [{ fqdn: 'grafana.example.com', type: 'A', error: 'refused' }],
        kept: [],
      }),
    });

    await h.service.removeAssignment('a-1');

    expect(h.repo.remove).toHaveBeenCalled();
    expect((h.logger as { warn: jest.Mock }).warn.mock.calls[0][0]).toContain(
      'grafana.example.com',
    );
  });

  it('refuses while application addresses still use the zone, and touches nothing', async () => {
    const h = make({
      published: [{ id: 'ep-1', fqdn: 'shop.control.example.com' }],
    });

    await expect(h.service.removeAssignment('a-1')).rejects.toThrow(
      ConflictException,
    );
    await expect(h.service.removeAssignment('a-1')).rejects.toThrow(
      /shop\.control\.example\.com/,
    );
    expect(h.release).not.toHaveBeenCalled();
    expect(h.repo.remove).not.toHaveBeenCalled();
  });

  it('does not find an assignment through another cluster', async () => {
    const h = make();

    await expect(h.service.removeAssignment('a-1', 'c-other')).rejects.toThrow(
      NotFoundException,
    );
    expect(h.release).not.toHaveBeenCalled();
    expect(h.repo.remove).not.toHaveBeenCalled();
  });

  it('withdraws every zone first when a cluster loses all of them', async () => {
    const h = make();

    await h.service.removeZoneFromCluster('c-1');

    expect(h.order).toEqual(['release', 'remove']);
  });
});
