const mockNodeMetrics = jest.fn();
const mockPodMetrics = jest.fn();
jest.mock('@kubernetes/client-node', () => ({
  Metrics: jest.fn().mockImplementation(() => ({
    getNodeMetrics: mockNodeMetrics,
    getPodMetrics: mockPodMetrics,
  })),
}));

import { SandboxTenantState } from '../entities/sandbox-tenant.entity';
import { SandboxSeatLimit } from '../gate/sandbox-seat-limit';
import { loadSandboxConfig } from '../sandbox.config';
import { MemoryRepository } from '../testing/memory-repository';
import { seatsInMemory } from './sandbox-seats.core';
import { SandboxSeatsService } from './sandbox-seats.service';

const numbers = () => {
  const kept = new Map<string, number>();
  return {
    remember: async (key: string, value: number) => void kept.set(key, value),
    recall: async (key: string) => kept.get(key) ?? null,
  };
};

describe('seatsInMemory', () => {
  const base = {
    occupied: 4,
    allocatableMi: 8000,
    usedMi: 2400,
    awakeMi: [],
    floorMi: 256,
  };

  it('counts a space at what it is guaranteed until it uses more', () => {
    expect(seatsInMemory(base)).toBe(4 + Math.floor(4000 / 256));
    expect(seatsInMemory({ ...base, awakeMi: [100, 60] })).toBe(19);
    expect(seatsInMemory({ ...base, awakeMi: [700, 900] })).toBe(4 + 5);
  });

  it('keeps the spaces held when the memory is gone, and offers none', () => {
    expect(seatsInMemory({ ...base, usedMi: 7900 })).toBe(4);
  });
});

describe('SandboxSeatLimit', () => {
  it('is the lower of the owner’s number and what the memory allows', async () => {
    const config = loadSandboxConfig({ SANDBOX_MAX_SLOTS: '20' });
    const limit = new SandboxSeatLimit(config, numbers() as never);
    expect(await limit.now()).toBe(20);
    await limit.record(14);
    expect(await limit.now()).toBe(14);
    await limit.record(35);
    expect(await limit.now()).toBe(20);
  });
});

describe('SandboxSeatsService', () => {
  const node = (name: string, over: Record<string, any> = {}) => ({
    metadata: { name, labels: over.labels ?? {} },
    spec: { unschedulable: over.unschedulable },
    status: { allocatable: { memory: '8000Mi' } },
  });
  const pod = (namespace: string, on: string) => ({
    metadata: { namespace, name: 'web' },
    spec: { nodeName: on },
  });

  const build = (nodes: unknown[], pods: unknown[], env = {}) => {
    const config = loadSandboxConfig({
      SANDBOX_CLUSTER_ID: 'c-1',
      SANDBOX_MAX_SLOTS: '50',
      ...env,
    });
    const limit = new SandboxSeatLimit(config, numbers() as never);
    const tenants = new MemoryRepository([
      { state: SandboxTenantState.CLAIMED, clusterId: 'c-1', namespace: 'g1' },
      { state: SandboxTenantState.CLAIMED, clusterId: 'c-1', namespace: 'g2' },
      { state: SandboxTenantState.READY, clusterId: 'c-1', namespace: 'g3' },
    ]);
    const service = new SandboxSeatsService(
      tenants as never,
      {
        findOne: async () => ({
          kubeconfigEncrypted: 'x',
          nodes: [
            { serverName: 'spare', metadata: { temporary: true } },
            { serverName: 'base' },
          ],
        }),
      } as never,
      {
        getKubeClient: () => ({
          coreApi: {
            listNode: async () => ({ items: nodes }),
            listPodForAllNamespaces: async () => ({ items: pods }),
          },
        }),
        makeKubeConfig: () => ({}),
        parseMemory: (text: string) => Number.parseInt(text, 10),
        nodeContainerFigures: async () => null,
      } as never,
      { decrypt: () => 'k' } as never,
      config,
      limit,
    );
    return { service, limit };
  };
  const use = (name: string, memory: string) => ({
    metadata: { name },
    usage: { memory },
  });

  it('plans on the machines that stay, with what runs on a spare one counted back', async () => {
    mockNodeMetrics.mockResolvedValue({
      items: [use('base', '2400Mi'), use('spare', '3000Mi'), use('m', '500Mi')],
    });
    mockPodMetrics.mockResolvedValue({
      items: [
        {
          metadata: { namespace: 'g1', name: 'web' },
          containers: [{ usage: { memory: '800Mi' } }],
        },
      ],
    });
    const { service, limit } = build(
      [
        node('base'),
        node('spare'),
        node('m', { labels: { 'node-role.kubernetes.io/control-plane': '' } }),
      ],
      [pod('g1', 'spare')],
    );
    // 80% of 8000 is 6400; 2400 on it and 800 to come back leave 3200, at 800 a space.
    expect(await service.measure()).toBe(2 + 4);
    expect(await limit.now()).toBe(6);
  });

  it('writes nothing when a machine’s use is unknown', async () => {
    mockNodeMetrics.mockResolvedValue({ items: [] });
    mockPodMetrics.mockResolvedValue({ items: [] });
    const { service, limit } = build([node('base')], []);
    expect(await service.measure()).toBeNull();
    expect(await limit.inMemory()).toBeNull();
  });
});
