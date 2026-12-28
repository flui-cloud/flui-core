jest.mock('@kubernetes/client-node', () => ({}));

import { WorkloadWatchService, workloadCounts } from './workload-watch.service';

const deployment = (over: Record<string, any> = {}) => ({
  metadata: { generation: 4 },
  spec: {
    replicas: 2,
    template: { metadata: { annotations: { 'flui.cloud/command': 'c-1' } } },
  },
  status: {
    observedGeneration: 4,
    replicas: 2,
    updatedReplicas: 2,
    readyReplicas: 2,
    ...over,
  },
});

describe('the counts of a workload', () => {
  it('is settled only once the controller has read the last change', () => {
    expect(workloadCounts('Deployment', deployment()).settled).toBe(true);
    expect(
      workloadCounts('Deployment', deployment({ observedGeneration: 3 }))
        .settled,
    ).toBe(false);
  });

  it('counts the copies of the version before', () => {
    expect(
      workloadCounts(
        'Deployment',
        deployment({ replicas: 3, updatedReplicas: 1 }),
      ),
    ).toMatchObject({
      desired: 2,
      updated: 1,
      outdated: 2,
      restartedBy: 'c-1',
    });
  });

  it('reads nothing as zero, never as ready', () => {
    expect(
      workloadCounts('Deployment', { spec: { replicas: 1 }, metadata: {} }),
    ).toMatchObject({ desired: 1, ready: 0, updated: 0 });
  });

  it('reads the fields of a workload that runs on every server', () => {
    expect(
      workloadCounts('DaemonSet', {
        metadata: { generation: 1 },
        spec: {},
        status: {
          observedGeneration: 1,
          desiredNumberScheduled: 3,
          currentNumberScheduled: 3,
          updatedNumberScheduled: 2,
          numberReady: 2,
        },
      }),
    ).toMatchObject({ desired: 3, ready: 2, updated: 2, outdated: 1 });
  });
});

function watch(
  app: Record<string, any>,
  kubernetes: Record<string, jest.Mock>,
  rows: { kind: string; name: string }[] = [{ kind: 'Deployment', name: 'w' }],
) {
  return new WorkloadWatchService(
    { findOne: async () => ({ kubeconfigEncrypted: 'sealed' }) } as never,
    {
      findById: async () => ({
        id: 'app-1',
        slug: 'shop',
        k8sNamespace: 'ns',
        clusterId: 'cl-1',
        ...app,
      }),
    } as never,
    { findByApplicationId: async () => rows } as never,
    kubernetes as never,
    { decrypt: () => 'kubeconfig' } as never,
  );
}

describe('looking at an application', () => {
  it('reads its autoscaler as it runs, not as it was saved', async () => {
    const getResource = jest.fn(async (_k: string, kind: string) =>
      kind === 'HorizontalPodAutoscaler'
        ? { spec: { minReplicas: 2, maxReplicas: 6 } }
        : deployment(),
    );
    const now = await watch({ scaling: { min: 1, max: 3 } }, {
      getResource,
    } as never).look('app-1');
    expect(now.autoscaling).toEqual({ running: true, min: 2, max: 6 });
  });

  it('says it does not know when the cluster does not answer about the autoscaler', async () => {
    const getResource = jest.fn(async (_k: string, kind: string) => {
      if (kind === 'HorizontalPodAutoscaler') throw new Error('timeout');
      return deployment();
    });
    const now = await watch({}, { getResource } as never).look('app-1');
    expect(now.autoscaling?.running).toBeNull();
  });

  it('refuses to answer for a workload that is not there', async () => {
    await expect(
      watch({}, { getResource: jest.fn(async () => null) }).look('app-1'),
    ).rejects.toThrow('The application is not there');
  });

  it('counts a replicated database as restarted instance by instance', async () => {
    const mark = 'cnpg';
    const pods = (marks: (string | undefined)[]) =>
      marks.map((m) => ({
        metadata: { annotations: m ? { [annotation]: m } : {} },
      }));
    const annotation = 'kubectl.kubernetes.io/restartedAt';
    const readObject = jest.fn(async () => ({
      metadata: {
        annotations: { [annotation]: mark, 'flui.cloud/command': 'c-9' },
      },
      spec: { instances: 3 },
      status: { readyInstances: 3 },
    }));
    const listPodsByLabel = jest.fn(async () => pods([mark, 'before', mark]));
    const now = await watch(
      { databaseHa: { state: 'active', cluster: 'shop-pg' } },
      { readObject, listPodsByLabel },
    ).look('app-1');
    expect(now).toMatchObject({
      desired: 3,
      ready: 3,
      updated: 2,
      outdated: 1,
      restartedBy: 'c-9',
    });
  });
});
