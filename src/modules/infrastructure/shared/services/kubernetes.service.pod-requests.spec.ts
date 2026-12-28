jest.mock('@kubernetes/client-node', () => ({}));

import { KubernetesService } from './kubernetes.service';

const pod = (
  namespace: string,
  phase: string,
  cpu: string,
  memory: string,
) => ({
  metadata: { namespace },
  status: { phase },
  spec: { containers: [{ resources: { requests: { cpu, memory } } }, {}] },
});

describe('what the running containers of a cluster are guaranteed', () => {
  it('is summed for the cluster and for each space, from the same containers', async () => {
    const service = Object.create(KubernetesService.prototype);
    service.getKubeClient = () => ({
      coreApi: {
        listPodForAllNamespaces: async () => ({
          items: [
            pod('p-shop', 'Running', '250m', '256Mi'),
            pod('i-shop-1', 'Running', '100m', '128Mi'),
            pod('i-shop-1', 'Running', '1', '1Gi'),
            pod('i-shop-1', 'Pending', '1', '1Gi'),
            pod('p-shop', 'Succeeded', '1', '1Gi'),
            {
              ...pod('p-shop', 'Pending', '1', '1Gi'),
              metadata: { namespace: 'p-shop', deletionTimestamp: new Date() },
            },
          ],
        }),
      },
    });

    expect(await service.getPodResourceRequests('kc')).toEqual({
      cpu: 1350,
      memory: 1408,
      byNamespace: {
        'p-shop': { cpu: 250, memory: 256 },
        'i-shop-1': { cpu: 1100, memory: 1152 },
      },
      waiting: { 'i-shop-1': { cpu: 1000, memory: 1024 } },
    });
  });
});
