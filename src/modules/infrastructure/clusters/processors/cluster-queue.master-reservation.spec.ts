jest.mock('@kubernetes/client-node', () => ({}));

import { ClusterQueueProcessor } from './cluster-queue.processor';
import { ClusterType } from '../entities/cluster.entity';
import {
  OperationStatus,
  OperationType,
} from '../../servers/entities/infrastructure-operations.entity';
import { getOperationSteps } from '../../operations/helpers/operation-steps.helper';

type NodeRow = { id: string; metadata?: Record<string, unknown> };

const master: NodeRow = { id: 'master' };
const worker: NodeRow = { id: 'worker' };
const temporary: NodeRow = { id: 'passing', metadata: { temporary: true } };

/** What a finished join did to the master: reserved it, or left it alone. */
async function join(before: NodeRow[], isTemporary: boolean) {
  const cluster = {
    id: 'c1',
    name: 'control',
    clusterType: ClusterType.CONTROL,
    nodeCount: before.length,
    nodes: before,
    metadata: { vnetConfig: { vnetId: 'v1' } },
  };
  const operation = {
    id: 'op',
    status: OperationStatus.PENDING,
    metadata: { operationSteps: getOperationSteps(OperationType.ADD_WORKER) },
  };
  const applyMasterProtection = jest.fn();
  const processor = Object.create(ClusterQueueProcessor.prototype);
  Object.assign(processor, {
    logger: { log() {}, warn() {}, error() {}, debug() {} },
    clusterRepository: {
      findOne: async () => cluster,
      update: jest.fn(),
      save: jest.fn(),
    },
    nodeRepository: { find: async () => [], findOne: async () => null },
    operationRepository: { findOne: async () => operation, save: jest.fn() },
    infraGateway: {
      emitProgress() {},
      emitCompleted() {},
      emitFailed() {},
    },
    orchestrationService: {
      createWorkerNodes: async () => [
        isTemporary ? { ...temporary, id: 'new' } : { id: 'new' },
      ],
    },
    clusterFirewallIntegrationService: { syncHostLayer: async () => null },
    capabilitiesFactory: {
      getCapabilitiesService: () => ({ getStaticCapabilities: () => ({}) }),
    },
    nodeEvents: { record: async () => null },
    moduleRef: { get: () => null },
    admitOnControlTunnel: async () => null,
    applyMasterProtection,
  });
  await processor
    .handleAddWorker({
      data: {
        operationId: 'op',
        clusterId: 'c1',
        count: 1,
        temporary: isTemporary,
      },
    })
    .catch(() => undefined);
  return applyMasterProtection.mock.calls.map(([, reserved]) => reserved);
}

describe('the master of a control cluster when a worker joins', () => {
  it('is reserved for the platform once a worker is there to stay', async () => {
    expect(await join([master], false)).toEqual([true]);
  });

  it('keeps its work when the worker leaves again after the peak', async () => {
    expect(await join([master], true)).toEqual([]);
  });

  it('is reserved by the first worker that stays, a temporary one before it or not', async () => {
    expect(await join([master, temporary], false)).toEqual([true]);
  });

  it('is left as it is when it already had a worker', async () => {
    expect(await join([master, worker], false)).toEqual([]);
  });
});
