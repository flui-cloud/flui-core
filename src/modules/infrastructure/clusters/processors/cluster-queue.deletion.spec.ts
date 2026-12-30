jest.mock('@kubernetes/client-node', () => ({}));

import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ClusterStatus } from '../entities/cluster.entity';
import { OperationStatus } from '../../servers/entities/infrastructure-operations.entity';
import { ClusterQueueProcessor } from './cluster-queue.processor';

const OURS = [
  { key: 'managed-by', value: 'flui-cloud' },
  { key: 'flui-cluster-id', value: 'cluster-1' },
];

/** Servers by id, as the provider tells them: a status, or `error` when it cannot be read. */
function world(options: {
  servers: Record<string, string>;
  networkLeft?: string;
  force?: boolean;
  attempts?: { made: number; of: number };
  foreign?: string[];
  stuck?: string[];
  volume?: 'deleted' | 'refused';
  orphans?: Array<{ id: string; name: string }>;
}) {
  const provider = { ...options.servers };
  const nodes = [
    { id: 'n1', serverName: 'shop-master', providerResourceId: '1' },
    { id: 'n2', serverName: 'shop-worker', providerResourceId: '2' },
  ];
  const cluster = {
    id: 'cluster-1',
    name: 'shop',
    provider: 'hetzner',
    region: 'fsn1',
    status: ClusterStatus.DELETING as string,
    metadata: {},
    sharedStorageVolumeId: options.volume ? '7' : null,
  };
  const said: Array<[string, Record<string, unknown>]> = [];
  const operations = new Map<string, { status: string; metadata: unknown }>();
  const deleteServer = jest.fn(async ({ server_id: id }) => {
    const failed = options.stuck?.includes(id);
    if (!failed) provider[id] = 'not-found';
    operations.set(`op-${id}`, {
      status: failed ? OperationStatus.FAILED : OperationStatus.COMPLETED,
      metadata: failed ? { error: 'locked' } : {},
    });
    return { id: `op-${id}` };
  });
  const closeNodeIntervals = jest.fn(async () => undefined);
  const processor = Object.create(
    ClusterQueueProcessor.prototype,
  ) as ClusterQueueProcessor;
  Object.assign(processor, {
    logger: {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    },
    clusterRepository: {
      findOne: jest.fn(async () => ({ ...cluster, nodes: [...nodes] })),
      update: jest.fn(async (_id: string, change: object) => {
        Object.assign(cluster, change);
      }),
      save: jest.fn(async (saved: object) => {
        Object.assign(cluster, saved);
      }),
    },
    nodeRepository: {
      save: jest.fn(async () => undefined),
      delete: jest.fn(async () => undefined),
      remove: jest.fn(async (node: { id: string }) => {
        nodes.splice(
          nodes.findIndex(({ id }) => id === node.id),
          1,
        );
      }),
    },
    operationRepository: {
      findOne: jest.fn(async ({ where }) => operations.get(where.id) ?? null),
    },
    billingIntervals: {
      closeNodeIntervals,
      closeVolumeIntervals: jest.fn(async () => undefined),
      closeClusterIntervals: jest.fn(async () => undefined),
    },
    serversService: {
      checkServerStatus: jest.fn(async (id: string) => provider[id]),
      validateServerOwnership: jest.fn(async (id: string) => {
        if (provider[id] === 'error') throw new NotFoundException('not found');
        if (options.foreign?.includes(id)) {
          throw new ForbiddenException('Node is not managed by Flui.');
        }
      }),
      getServersByProvider: jest.fn(async () =>
        (options.orphans ?? []).map((orphan) => ({ ...orphan, labels: OURS })),
      ),
      deleteServer,
    },
    providerFactory: {
      getProvider: () => ({
        deleteVolume: async () => {
          if (options.volume === 'refused') throw new Error('attached');
        },
      }),
    },
    clusterSshCleanupService: { cleanupClusterSSHKeys: async () => [] },
    clusterDeletionService: {
      cleanupClusterFirewall: async () => true,
      cleanupClusterNetwork: async () => {
        if (cluster.status !== ClusterStatus.DELETED) return 'too soon';
        return options.networkLeft ?? null;
      },
      cleanupClusterDnsRecords: async () => undefined,
      cleanupClusterScalingGroups: async () => undefined,
    },
    infraGateway: {
      emitProgress: jest.fn(),
      emitCompleted: jest.fn(),
      emitFailed: jest.fn(),
    },
    waitForCreationToStop: async () => undefined,
    updateOperationStatus: jest.fn(
      async (_id: string, status: string, metadata: object) => {
        said.push([status, metadata as Record<string, unknown>]);
      },
    ),
  });
  return {
    cluster,
    deleteServer,
    closeNodeIntervals,
    last: () => said.at(-1),
    run: () =>
      processor.handleDeleteCluster({
        id: 'job-1',
        attemptsMade: options.attempts?.made ?? 0,
        opts: { attempts: options.attempts?.of ?? 1 },
        data: {
          operationId: 'op',
          clusterId: 'cluster-1',
          force: options.force ?? false,
        },
      } as never),
  };
}

describe('deleting a cluster', () => {
  it('deletes running servers without being forced', async () => {
    const t = world({ servers: { 1: 'running', 2: 'running' } });
    await t.run();
    expect(t.deleteServer).toHaveBeenCalledTimes(2);
    expect(t.cluster.status).toBe(ClusterStatus.DELETED);
    expect(t.last()?.[1]).not.toHaveProperty('leftAtProvider');
  });

  it('counts a server already gone from the provider as deleted', async () => {
    const t = world({ servers: { 1: 'running', 2: 'not-found' } });
    await t.run();
    expect(t.deleteServer).toHaveBeenCalledTimes(1);
    expect(t.cluster.status).toBe(ClusterStatus.DELETED);
  });

  it('never takes a provider it could not read for a server that is gone', async () => {
    const t = world({ servers: { 1: 'running', 2: 'error' } });
    await expect(t.run()).rejects.toThrow('may still be there');
    expect(t.cluster.status).toBe(ClusterStatus.DELETION_FAILED);
  });

  it('keeps the cluster, with the reason, when a server cannot be deleted', async () => {
    const t = world({ servers: { 1: 'running', 2: 'running' }, stuck: ['2'] });
    await expect(t.run()).rejects.toThrow('locked');
    expect(t.cluster.status).toBe(ClusterStatus.DELETION_FAILED);
    expect(t.cluster.metadata).toMatchObject({
      deletionError: expect.stringContaining('shop-worker'),
    });
  });

  it('hears every server out before failing, and stops billing the ones that went', async () => {
    const t = world({
      servers: { 1: 'running', 2: 'running', 9: 'running' },
      orphans: [{ id: '9', name: 'shop-lost' }],
      stuck: ['1', '9'],
    });
    await expect(t.run()).rejects.toThrow(
      'shop-master: locked; shop-lost: locked',
    );
    expect(t.closeNodeIntervals.mock.calls).toEqual([['n2']]);
  });

  it('is not called failed while it still has another go', async () => {
    const t = world({
      servers: { 1: 'running', 2: 'running' },
      stuck: ['2'],
      attempts: { made: 0, of: 3 },
    });
    await expect(t.run()).rejects.toThrow('locked');
    expect(t.cluster.status).toBe(ClusterStatus.DELETING);
    expect(t.last()).toEqual([
      OperationStatus.IN_PROGRESS,
      expect.objectContaining({
        message: expect.stringMatching(/locked\. Trying again/),
      }),
    ]);
  });

  it('says so when a server of the cluster without a record cannot be deleted', async () => {
    const t = world({
      servers: { 1: 'running', 2: 'running', 9: 'running' },
      orphans: [{ id: '9', name: 'shop-lost' }],
    });
    t.deleteServer.mockImplementationOnce(
      t.deleteServer.getMockImplementation()!,
    );
    t.deleteServer.mockImplementationOnce(
      t.deleteServer.getMockImplementation()!,
    );
    t.deleteServer.mockRejectedValueOnce(new Error('locked'));
    await expect(t.run()).rejects.toThrow('shop-lost: locked');
  });

  describe('removed from Flui anyway', () => {
    it('ends, naming what stayed at the provider', async () => {
      const t = world({
        servers: { 1: 'running', 2: 'running' },
        stuck: ['2'],
        volume: 'refused',
        force: true,
      });
      await t.run();
      expect(t.cluster.status).toBe(ClusterStatus.DELETED);
      expect(t.last()?.[1]).toMatchObject({
        message: expect.stringContaining('shop-worker'),
        leftAtProvider: [
          { kind: 'server', name: 'shop-worker', id: '2', status: 'running' },
          { kind: 'volume' },
        ],
      });
    });

    it('names the private network the provider would not remove', async () => {
      const t = world({
        servers: { 1: 'running', 2: 'running' },
        networkLeft: 'shop-network',
      });
      await t.run();
      expect(t.last()?.[1]).toMatchObject({
        message: expect.stringContaining('private network shop-network'),
        leftAtProvider: [{ kind: 'network', name: 'shop-network' }],
      });
    });

    it('still does not delete a server Flui did not make', async () => {
      const t = world({
        servers: { 1: 'running', 2: 'running' },
        foreign: ['2'],
        force: true,
      });
      await t.run();
      expect(t.deleteServer).toHaveBeenCalledTimes(1);
      expect(t.last()?.[1]).toMatchObject({
        leftAtProvider: [{ name: 'shop-worker' }],
      });
    });
  });
});
