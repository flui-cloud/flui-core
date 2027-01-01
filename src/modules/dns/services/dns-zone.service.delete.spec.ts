import { ConflictException } from '@nestjs/common';
import { ClusterStatus } from '../../infrastructure/clusters/entities/cluster.entity';
import { AppEndpointEntity } from '../entities/app-endpoint.entity';
import { ClusterDnsZoneEntity } from '../entities/cluster-dns-zone.entity';
import { DnsZoneEntity } from '../entities/dns-zone.entity';
import { DnsZoneService } from './dns-zone.service';

const on = (id: string, status: ClusterStatus) => ({ id, cluster: { status } });

describe('deleting a DNS zone', () => {
  const zoneWith = (clusterAssignments: unknown[]) => {
    const done: unknown[][] = [];
    const manager = {
      update: async (entity: unknown, _where: unknown, set: unknown) =>
        done.push(['update', entity, set]),
      delete: async (entity: unknown) => done.push(['delete', entity]),
    };
    const repository = {
      findOne: async () => ({
        id: 'z',
        zoneName: 'example.com',
        clusterAssignments,
      }),
      manager: {
        transaction: (work: (m: typeof manager) => Promise<void>) =>
          work(manager),
      },
    };
    return { done, zones: new DnsZoneService(repository as any, {} as any) };
  };

  it('is refused while a cluster publishes under it, counting only those that exist', async () => {
    const { done, zones } = zoneWith([
      on('a', ClusterStatus.READY),
      on('b', ClusterStatus.DELETED),
    ]);
    const asked = zones.deleteZone('z');
    await expect(asked).rejects.toThrow(ConflictException);
    await expect(asked).rejects.toThrow('still assigned to 1 cluster(s)');
    expect(done).toEqual([]);
  });

  it('takes along what deleted clusters left behind', async () => {
    const { done, zones } = zoneWith([on('b', ClusterStatus.DELETED)]);
    await zones.deleteZone('z');
    expect(done).toEqual([
      ['update', AppEndpointEntity, { clusterDnsZoneId: null }],
      ['delete', ClusterDnsZoneEntity],
      ['delete', DnsZoneEntity],
    ]);
  });

  it('deletes a zone no cluster ever used', async () => {
    const { done, zones } = zoneWith([]);
    await zones.deleteZone('z');
    expect(done).toEqual([['delete', DnsZoneEntity]]);
  });
});
