jest.mock('@kubernetes/client-node', () => ({}));

import { SystemAppCatalogService } from './system-app-catalog.service';
import { ClusterStatus } from '../../infrastructure/clusters/entities/cluster.entity';

describe('discovery after a platform restore', () => {
  function harness(owner: { status: ClusterStatus; deletedAt?: Date } | null) {
    const created: Array<Record<string, unknown>> = [];
    const updated: Array<[string, Record<string, unknown>]> = [];
    const clearedResources: string[] = [];

    const getResource = jest.fn(
      async (_kc: string, kind: string, name: string) => {
        if (name !== 'postgres') return null;
        if (kind !== 'StatefulSet' && kind !== 'Service') return null;
        return {
          kind,
          metadata: {
            name,
            namespace: 'flui-system',
            resourceVersion: '1',
            labels: { 'flui.cloud/owner-kind': 'platform' },
          },
          spec: { ports: [{ port: 5432 }] },
        };
      },
    );

    const clusters: Record<string, unknown> = {
      live: { id: 'live', clusterType: 'control', kubeconfigEncrypted: 'enc' },
      ...(owner
        ? { old: { id: 'old', clusterType: 'control', ...owner } }
        : {}),
    };

    const service = new SystemAppCatalogService(
      {
        findOne: async ({ where }: { where: { id: string } }) =>
          clusters[where.id] ?? null,
      } as never,
      {
        getResource,
        applyManifest: jest.fn(async () => []),
        getDeploymentContainerImage: jest.fn(async () => null),
      } as never,
      { decrypt: () => 'kubeconfig' } as never,
      {
        findByClusterIdAndCategory: async () => [],
        findBySlug: async (slug: string) =>
          slug === 'postgres'
            ? { id: 'restored-pg', slug, clusterId: 'old' }
            : null,
        create: async (data: Record<string, unknown>) => {
          created.push(data);
          return { id: 'new-row', ...data };
        },
        update: async (id: string, data: Record<string, unknown>) => {
          updated.push([id, data]);
          return { id, ...data };
        },
      } as never,
      {
        create: async () => ({ id: 'res-1' }),
        deleteByApplicationId: async (id: string) => {
          clearedResources.push(id);
        },
      } as never,
    );

    return { service, created, updated, clearedResources };
  }

  it('takes over the row its predecessor left on the retired control cluster', async () => {
    const h = harness({ status: ClusterStatus.DELETED, deletedAt: new Date() });

    const result = await h.service.discoverSystemApps('live');

    expect(result.errors).toEqual([]);
    expect(h.created).toEqual([]);
    expect(h.clearedResources).toEqual(['restored-pg']);
    expect(h.updated).toHaveLength(1);
    const [id, data] = h.updated[0];
    expect(id).toBe('restored-pg');
    expect(data).toEqual(
      expect.objectContaining({
        clusterId: 'live',
        slug: 'postgres',
        deletedAt: null,
      }),
    );
    expect(result.discovered).toEqual([
      expect.objectContaining({ id: 'restored-pg' }),
    ]);
  });

  it('never takes a row from a cluster still in service', async () => {
    const h = harness({ status: ClusterStatus.READY });

    await h.service.discoverSystemApps('live');

    expect(h.updated).toEqual([]);
    expect(h.clearedResources).toEqual([]);
    expect(h.created).toHaveLength(1);
  });
});
