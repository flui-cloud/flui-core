const mockNodeMetrics = jest.fn();
const mockPodMetrics = jest.fn();
jest.mock('@kubernetes/client-node', () => ({
  Metrics: jest.fn().mockImplementation(() => ({
    getNodeMetrics: mockNodeMetrics,
    getPodMetrics: mockPodMetrics,
  })),
}));

import {
  MemoryPressureService,
  PRESSURE_TAINT,
} from './memory-pressure.service';
import { ClusterEntity } from '../../clusters/entities/cluster.entity';
import { ClusterNodeEntity } from '../../clusters/entities/cluster-node.entity';

const cluster = {
  id: 'c-1',
  name: 'guests',
  kubeconfigEncrypted: 'x',
} as ClusterEntity;

const HOUR_AGO = new Date(Date.now() - 3_600_000);

const node = (name: string, taints: unknown[] = []) => ({
  metadata: { name, resourceVersion: '7' },
  spec: { taints },
  status: {
    allocatable: { memory: '1000Mi' },
    conditions: [{ type: 'Ready', status: 'True' }],
  },
});

const pod = (name: string, on: string, over: Record<string, any> = {}) => ({
  metadata: {
    namespace: 'guest',
    name: `${name}-abc-1`,
    labels: {
      'flui-app-id': name,
      'app.kubernetes.io/instance': name,
      'pod-template-hash': 'abc',
    },
    ownerReferences: [{ kind: 'ReplicaSet', name: `${name}-abc` }],
    ...over.metadata,
  },
  spec: { nodeName: on, volumes: [], ...over.spec },
  status: { startTime: over.startTime ?? HOUR_AGO },
});

const use = (name: string, memory: string) => ({
  metadata: { name },
  usage: { memory },
});

const podUse = (name: string, memory: string) => ({
  metadata: { namespace: 'guest', name: `${name}-abc-1` },
  containers: [{ usage: { memory } }],
});

function harness(nodes: unknown[], pods: unknown[]) {
  const store: number[] = [];
  const coreApi = {
    listNode: jest.fn().mockResolvedValue({ items: nodes }),
    readNode: jest.fn(async ({ name }: { name: string }) =>
      (nodes as any[]).find((item) => item.metadata.name === name),
    ),
    listPodForAllNamespaces: jest.fn().mockResolvedValue({ items: pods }),
  };
  const kubernetes = {
    getKubeClient: jest.fn().mockReturnValue({ coreApi }),
    makeKubeConfig: jest.fn().mockReturnValue({}),
    parseMemory: (text: string) => Number.parseInt(text, 10),
    nodeContainerFigures: jest.fn().mockResolvedValue(null),
    restartWorkload: jest.fn().mockResolvedValue(undefined),
    mergePatchObject: jest.fn().mockResolvedValue(undefined),
  };
  const numbers = {
    sample: jest.fn(async (_: string, value: number, keep: number) => {
      store.unshift(value);
      store.splice(keep);
    }),
    samples: jest.fn(async () => [...store]),
  };
  return {
    service: new MemoryPressureService(
      kubernetes as never,
      { decrypt: () => 'kubeconfig' } as never,
      numbers as never,
    ),
    kubernetes,
    numbers,
    coreApi,
  };
}

const metrics = (nodes: unknown[], pods: unknown[] = []) => {
  mockNodeMetrics.mockResolvedValue({ items: nodes });
  mockPodMetrics.mockResolvedValue({ items: pods });
};

describe('reading the memory of a fleet', () => {
  it('counts a reading only when the reconciler asks', async () => {
    const h = harness([node('a')], []);
    metrics([use('a', '900Mi')]);
    for (let i = 0; i < 5; i += 1) {
      const seen = await h.service.read('g', cluster, 80, false);
      expect(seen?.state).toBe('rising');
    }
    await h.service.read('g', cluster, 80, true);
    await h.service.read('g', cluster, 80, true);
    expect((await h.service.read('g', cluster, 80, true))?.state).toBe('short');
  });

  it('decides nothing when the cluster does not answer', async () => {
    const h = harness([node('a')], []);
    mockNodeMetrics.mockRejectedValue(new Error('metrics unavailable'));
    mockPodMetrics.mockResolvedValue({ items: [] });
    expect(await h.service.read('g', cluster, 80, true)).toBeNull();
    expect(h.numbers.sample).not.toHaveBeenCalled();
  });

  it('moves only what keeps nothing on the full machine', async () => {
    const withDisk = pod('db', 'a', {
      spec: { volumes: [{ persistentVolumeClaim: { claimName: 'd' } }] },
    });
    const tied = pod('tied', 'a', {
      spec: { nodeSelector: { 'kubernetes.io/hostname': 'a' } },
    });
    const fresh = pod('fresh', 'a', { startTime: new Date() });
    const flui = pod('platform', 'a', { metadata: { labels: {} } });
    const h = harness(
      [node('a'), node('b')],
      [withDisk, tied, fresh, flui, pod('web', 'a'), pod('other', 'b')],
    );
    metrics(
      [use('a', '900Mi'), use('b', '100Mi')],
      ['db', 'tied', 'fresh', 'platform', 'web'].map((n) => podUse(n, '100Mi')),
    );
    const seen = await h.service.read('g', cluster, 80, true);
    expect(seen?.state).toBe('uneven');
    expect(seen?.toMove).toEqual([
      { namespace: 'guest', workload: 'web', app: 'web', usedMi: 100 },
    ]);
  });
});

describe('giving a node back', () => {
  it('weighs what its apps really use on the machines that stay', async () => {
    const h = harness([node('a'), node('b')], [pod('web', 'b')]);
    metrics([use('a', '600Mi'), use('b', '300Mi')], [podUse('web', '100Mi')]);
    const after = await h.service.withoutNode(
      cluster,
      { serverName: 'b' } as ClusterNodeEntity,
      80,
    );
    expect(after).toEqual({ fits: false, percent: 70, node: 'a' });
  });
});

describe('moving apps off a full machine', () => {
  const apps = ['web', 'api'].map((name) => ({
    namespace: 'guest',
    workload: name,
    app: name,
    usedMi: 1,
  }));

  it('marks it as the last choice first, and reports only what moved', async () => {
    const h = harness([node('a', [{ key: 'kept', effect: 'NoSchedule' }])], []);
    h.kubernetes.restartWorkload.mockRejectedValueOnce(new Error('no'));
    expect(await h.service.relieve(cluster, 'a', apps)).toEqual(['api']);
    expect(h.kubernetes.mergePatchObject).toHaveBeenCalledWith(
      'kubeconfig',
      expect.objectContaining({
        metadata: { name: 'a', resourceVersion: '7' },
        spec: {
          taints: [
            { key: 'kept', effect: 'NoSchedule' },
            { key: PRESSURE_TAINT, effect: 'PreferNoSchedule' },
          ],
        },
      }),
    );
  });

  it('takes the mark off and leaves every other taint', async () => {
    const h = harness(
      [
        node('a', [
          { key: 'kept', effect: 'NoSchedule' },
          { key: PRESSURE_TAINT, effect: 'PreferNoSchedule' },
        ]),
        node('b'),
      ],
      [],
    );
    await h.service.settle(cluster);
    expect(h.kubernetes.mergePatchObject).toHaveBeenCalledTimes(1);
    expect(h.kubernetes.mergePatchObject.mock.calls[0][1].spec.taints).toEqual([
      { key: 'kept', effect: 'NoSchedule' },
    ]);
  });
});
