jest.mock('@kubernetes/client-node', () => ({}));

import {
  JOIN_LIMIT_MS,
  SERVER_PURCHASE_LIMIT_MS,
} from '../utils/creation-time-limits.util';
import { ClusterBoundsRegistry } from './cluster-bounds.registry';
import {
  BadRequestException,
  GoneException,
  NotFoundException,
} from '@nestjs/common';

// cluster-scaling → cluster-node-scaling → kubernetes.service pulls in the
// ESM-only @kubernetes/client-node, which jest can't transform. The service is
// not exercised here (nodeScalingService is fully stubbed), so replace the
// module with a stub via a factory so the real file (and the ESM import) is
// never evaluated.
jest.mock('../../shared/services/kubernetes.service', () => ({
  KubernetesService: class {},
}));

import { ClusterScalingService } from './cluster-scaling.service';
import { ClusterStatus } from '../entities/cluster.entity';
import { NodeType } from '../entities/cluster-node.entity';
import { OperationType } from '../../servers/entities/infrastructure-operations.entity';

describe('ClusterScalingService', () => {
  function makeService(
    overrides: {
      cluster?: any;
      ownAddresses?: boolean;
      firewallId?: string | null;
      queueAdd?: jest.Mock;
      saveOp?: jest.Mock;
      byosRemove?: jest.Mock;
      managedFirewall?: { providerFirewallId?: string | null } | null;
      providers?: unknown;
    } = {},
  ) {
    const queueAdd = overrides.queueAdd ?? jest.fn().mockResolvedValue({});
    const saveOp =
      overrides.saveOp ??
      jest
        .fn()
        .mockImplementation((op) => Promise.resolve({ ...op, id: 'op-1' }));

    const clusterRepo = {
      findOne: jest.fn().mockResolvedValue(overrides.cluster ?? null),
    };
    const nodeRepo = { delete: jest.fn(), save: jest.fn() };
    const opRepo = {
      create: jest.fn().mockImplementation((x) => x),
      save: saveOp,
    };
    const queue = { add: queueAdd } as any;
    const firewallsService = {
      getFirewallByClusterId: jest
        .fn()
        .mockResolvedValue(
          overrides.firewallId === undefined
            ? { id: 'fw-1' }
            : overrides.firewallId
              ? { id: overrides.firewallId }
              : null,
        ),
    } as any;

    const capabilitiesFactory = {
      isProviderSupported: jest.fn().mockReturnValue(true),
      getCapabilitiesService: jest.fn().mockReturnValue({
        getStaticCapabilities: () => ({
          features: { nodeProvisioning: true },
          ownAddresses: overrides.ownAddresses,
        }),
      }),
    };
    const nodeScalingService = {
      assertNodeUnlocked: jest.fn().mockResolvedValue(undefined),
    };
    const byosNodeRemoval = {
      removeWorker: overrides.byosRemove ?? jest.fn(),
    };
    const nodeEvents = { record: jest.fn().mockResolvedValue(null) };
    const firewallState = {
      getFirewallByClusterId: jest
        .fn()
        .mockImplementation(() =>
          overrides.managedFirewall
            ? Promise.resolve(overrides.managedFirewall)
            : Promise.reject(new NotFoundException('none')),
        ),
    };
    const svc = new ClusterScalingService(
      clusterRepo as any,
      nodeRepo as any,
      opRepo as any,
      queue,
      firewallsService,
      capabilitiesFactory as any,
      nodeScalingService as any,
      byosNodeRemoval as any,
      new ClusterBoundsRegistry(),
      nodeEvents as any,
      firewallState as any,
      overrides.providers as any,
    );
    return {
      svc,
      nodeEvents,
      queueAdd,
      saveOp,
      clusterRepo,
      opRepo,
      firewallsService,
      byosNodeRemoval,
    };
  }

  const baseCluster = (extra: Partial<any> = {}) => ({
    id: 'c-1',
    name: 'test',
    provider: 'HETZNER',
    status: ClusterStatus.READY,
    metadata: { vnetConfig: { vnetId: 'vnet-1', subnetId: 'sub-1' } },
    nodes: [
      { id: 'n-master', nodeType: NodeType.MASTER, serverName: 'master' },
      { id: 'n-w1', nodeType: NodeType.WORKER, serverName: 'w1' },
    ],
    nodeCount: 2,
    minNodes: 1,
    maxNodes: 5,
    masterIpAddress: '1.2.3.4',
    bootstrapKeyId: 'bk-1',
    ...extra,
  });

  describe('addWorkers', () => {
    it('queues add-worker job with default count=1', async () => {
      const { svc, queueAdd } = makeService({ cluster: baseCluster() });
      const op = await svc.addWorkers('c-1');
      expect(op.operationType).toBe(OperationType.ADD_WORKER);
      expect(queueAdd).toHaveBeenCalledWith(
        'add-worker',
        expect.objectContaining({ count: 1, providerFirewallIds: ['fw-1'] }),
        expect.any(Object),
      );
    });

    it.each([
      [1, 1],
      [2, 1],
      [3, 2],
      [5, 3],
    ])(
      'gives %i worker(s) time for %i purchase(s) and joins in a row, so nobody takes the job for lost',
      async (count, inARow) => {
        const { svc, queueAdd } = makeService({
          cluster: baseCluster({ maxNodes: 20 }),
        });
        await svc.addWorkers('c-1', count);
        const { timeout, attempts } = queueAdd.mock.calls[0][2];
        expect(attempts).toBe(1);
        expect(timeout).toBeGreaterThan(
          inARow * (SERVER_PURCHASE_LIMIT_MS + JOIN_LIMIT_MS),
        );
      },
    );

    it('adds an arm worker and carries the warning on the operation', async () => {
      const providers = {
        getProvider: () => ({
          getNodeSizes: async () => [
            { id: '45', name: 'cax11', architecture: 'arm' },
          ],
        }),
      };
      const { svc, queueAdd } = makeService({
        cluster: baseCluster({ nodeSize: 'cax11' }),
        providers,
      });
      const op = await svc.addWorkers('c-1');
      expect(queueAdd).toHaveBeenCalled();
      expect(op.metadata.warnings).toEqual([
        {
          code: 'ARM_SERVER',
          message:
            'Arm server: apps deployed from a repository are built for x86 and will not run on it. Catalog apps run normally.',
        },
      ]);
    });

    it('carries no warning for an x86 worker', async () => {
      const providers = {
        getProvider: () => ({
          getNodeSizes: async () => [
            { id: '1', name: 'cx23', architecture: 'x86' },
          ],
        }),
      };
      const { svc } = makeService({
        cluster: baseCluster({ nodeSize: 'cx23' }),
        providers,
      });
      const op = await svc.addWorkers('c-1');
      expect(op.metadata.warnings).toBeUndefined();
    });

    it('rejects count > 5', async () => {
      const { svc } = makeService({ cluster: baseCluster() });
      await expect(svc.addWorkers('c-1', 6)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('rejects count < 1', async () => {
      const { svc } = makeService({ cluster: baseCluster() });
      await expect(svc.addWorkers('c-1', 0)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('rejects when cluster not found', async () => {
      const { svc } = makeService({ cluster: null });
      await expect(svc.addWorkers('c-1', 1)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('rejects when cluster has no VNet', async () => {
      const { svc } = makeService({
        cluster: baseCluster({ metadata: {} }),
      });
      await expect(svc.addWorkers('c-1', 1)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('adds one without a VNet where the servers sit in a network of their own', async () => {
      const { svc } = makeService({
        cluster: baseCluster({ metadata: {} }),
        ownAddresses: true,
      });
      await expect(svc.addWorkers('c-1', 1)).resolves.toBeDefined();
    });

    it('rejects when cluster status not READY', async () => {
      const { svc } = makeService({
        cluster: baseCluster({ status: ClusterStatus.CREATING }),
      });
      await expect(svc.addWorkers('c-1', 1)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('rejects when projected count exceeds maxNodes', async () => {
      const { svc } = makeService({
        cluster: baseCluster({ maxNodes: 2 }), // already 2 nodes (master+1)
      });
      await expect(svc.addWorkers('c-1', 2)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('passes empty providerFirewallIds when no firewall found', async () => {
      const { svc, queueAdd } = makeService({
        cluster: baseCluster(),
        firewallId: null,
      });
      await svc.addWorkers('c-1', 1);
      expect(queueAdd).toHaveBeenCalledWith(
        'add-worker',
        expect.objectContaining({ providerFirewallIds: [] }),
        expect.any(Object),
      );
    });
  });

  describe('the firewall a new worker is born inside', () => {
    it('takes the provider firewall of the cluster firewall, not the legacy row', async () => {
      const { svc, queueAdd } = makeService({
        cluster: baseCluster(),
        firewallId: null,
        managedFirewall: { providerFirewallId: 'fr-par-1:sg-1' },
      });
      await svc.addWorkers('c1', 1);
      expect(queueAdd.mock.calls[0][1].providerFirewallIds).toEqual([
        'fr-par-1:sg-1',
      ]);
    });

    it('refuses to add a node outside a firewall that has no provider ID', async () => {
      const { svc, queueAdd } = makeService({
        cluster: baseCluster(),
        managedFirewall: { providerFirewallId: null },
      });
      await expect(svc.addWorkers('c1', 1)).rejects.toThrow(/outside it/);
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it('still uses the legacy row for clusters that only have that', async () => {
      const { svc, queueAdd } = makeService({
        cluster: baseCluster(),
        firewallId: '11535759',
      });
      await svc.addWorkers('c1', 1);
      expect(queueAdd.mock.calls[0][1].providerFirewallIds).toEqual([
        '11535759',
      ]);
    });
  });

  describe('removeAttachedWorker', () => {
    it('sends a node Flui bought back to the scaling group', async () => {
      const { svc, queueAdd } = makeService({ cluster: baseCluster() });
      await expect(
        svc.removeAttachedWorker('c-1', 'n-w1', 'ada'),
      ).rejects.toBeInstanceOf(GoneException);
      expect(queueAdd).not.toHaveBeenCalled();
    });
  });

  describe('removeWorker', () => {
    it('queues remove-worker job for a worker', async () => {
      const cluster = baseCluster({
        nodes: [
          { id: 'n-master', nodeType: NodeType.MASTER, serverName: 'master' },
          { id: 'n-w1', nodeType: NodeType.WORKER, serverName: 'w1' },
          { id: 'n-w2', nodeType: NodeType.WORKER, serverName: 'w2' },
        ],
      });
      const { svc, queueAdd } = makeService({ cluster });
      const op = await svc.removeWorker('c-1', 'n-w1');
      expect(op.operationType).toBe(OperationType.REMOVE_WORKER);
      expect(queueAdd).toHaveBeenCalledWith(
        'remove-worker',
        expect.objectContaining({ clusterId: 'c-1', nodeId: 'n-w1' }),
        expect.any(Object),
      );
    });

    it('rejects removing the master', async () => {
      const { svc } = makeService({ cluster: baseCluster() });
      await expect(svc.removeWorker('c-1', 'n-master')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('rejects a removal that would take the cluster below its floor', async () => {
      // Two nodes, floor of two: taking one away breaches it.
      const { svc } = makeService({
        cluster: baseCluster({ minNodes: 2 }),
      });
      await expect(svc.removeWorker('c-1', 'n-w1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('counts the master in the floor, so a floor of one leaves the last worker removable', async () => {
      // The same two nodes against a floor of one: the fleet lands on the
      // floor rather than under it. Counting workers alone used to refuse this
      // while the ceiling at the other end of the fence counted every node.
      const { svc } = makeService({
        cluster: baseCluster({ minNodes: 1 }),
      });
      await expect(svc.removeWorker('c-1', 'n-w1')).resolves.toBeDefined();
    });

    it('rejects unknown nodeId', async () => {
      const { svc } = makeService({ cluster: baseCluster() });
      await expect(svc.removeWorker('c-1', 'unknown')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('rejects unknown cluster', async () => {
      const { svc } = makeService({ cluster: null });
      await expect(svc.removeWorker('c-1', 'n-w1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('delegates to the BYOS removal path (no queue) for byos clusters', async () => {
      const cluster = baseCluster({
        provider: 'byos',
        metadata: {},
        nodes: [
          { id: 'n-master', nodeType: NodeType.MASTER, serverName: 'master' },
          { id: 'n-w1', nodeType: NodeType.WORKER, serverName: 'w1' },
          { id: 'n-w2', nodeType: NodeType.WORKER, serverName: 'w2' },
        ],
      });
      const byosRemove = jest
        .fn()
        .mockResolvedValue({ id: 'op-byos', operationType: 'remove_worker' });
      const { svc, queueAdd, byosNodeRemoval } = makeService({
        cluster,
        byosRemove,
      });
      const op = await svc.removeWorker('c-1', 'n-w1');
      expect(byosNodeRemoval.removeWorker).toHaveBeenCalledWith(
        cluster,
        expect.objectContaining({ id: 'n-w1' }),
      );
      expect(queueAdd).not.toHaveBeenCalled();
      expect(op).toEqual(expect.objectContaining({ id: 'op-byos' }));
    });

    it('still guards the master on byos clusters (validation precedes the branch)', async () => {
      const byosRemove = jest.fn();
      const { svc, byosNodeRemoval } = makeService({
        cluster: baseCluster({ provider: 'byos', metadata: {} }),
        byosRemove,
      });
      await expect(svc.removeWorker('c-1', 'n-master')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(byosNodeRemoval.removeWorker).not.toHaveBeenCalled();
    });
  });
});
