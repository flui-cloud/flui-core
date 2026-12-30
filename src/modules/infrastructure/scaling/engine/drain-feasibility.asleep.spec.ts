jest.mock('@kubernetes/client-node', () => ({
  CoreV1Api: class {},
  PolicyV1Api: class {},
}));

import { StackInstanceEntity } from '../../../stacks/entities/stack-instance.entity';
import { NodeType } from '../../clusters/entities/cluster-node.entity';
import { DrainFeasibilityService } from './drain-feasibility.service';

const volume = (namespace: string, on: string) => ({
  metadata: { name: `pv-${namespace}` },
  spec: {
    claimRef: { namespace, name: 'data' },
    nodeAffinity: {
      required: {
        nodeSelectorTerms: [
          {
            matchExpressions: [
              { key: 'kubernetes.io/hostname', operator: 'In', values: [on] },
            ],
          },
        ],
      },
    },
  },
});

const check = async (asleep: string[], on = 'worker-2') => {
  const none = async () => ({ items: [] });
  const api = {
    listPodForAllNamespaces: none,
    listPodDisruptionBudgetForAllNamespaces: none,
    listNamespacedPod: none,
    listPersistentVolume: async () => ({ items: [volume('i-shop-1', on)] }),
    readNode: async () => ({ metadata: { labels: {} } }),
  };
  const find = jest.fn(async () =>
    asleep.map((namespace) => ({ id: namespace, namespace })),
  );
  const service = new DrainFeasibilityService(
    { find: async () => [], manager: { find } } as never,
    { makeKubeConfig: () => ({ makeApiClient: () => api }) } as never,
    { decrypt: () => 'kubeconfig' } as never,
  );
  const result = await service.check(
    { id: 'c1', kubeconfigEncrypted: 'x' } as never,
    { serverName: 'worker-2', nodeType: NodeType.WORKER } as never,
  );
  return { result, find };
};

describe('a server that holds the data of a temporary instance that sleeps', () => {
  it('is not given back: the instance could not wake anywhere else', async () => {
    const { result, find } = await check(['i-shop-1']);
    expect(result.ok).toBe(false);
    expect(result.blockers.map((b) => b.what)).toEqual(['i-shop-1/data']);
    expect(find).toHaveBeenCalledWith(
      StackInstanceEntity,
      expect.objectContaining({
        where: expect.objectContaining({ clusterId: 'c1' }),
      }),
    );
  });

  it('is given back as before when nothing there sleeps, or its data is elsewhere', async () => {
    expect((await check([])).result.ok).toBe(true);
    const elsewhere = await check(['i-shop-1'], 'worker-1');
    expect(elsewhere.result.ok).toBe(true);
    expect(elsewhere.find).not.toHaveBeenCalled();
  });
});
