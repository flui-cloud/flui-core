jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));

import { KubernetesService } from './kubernetes.service';

describe('KubernetesService node probes', () => {
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

  function build(pods: Array<{ name: string; phase: string; created: Date }>) {
    const deleted: string[] = [];
    const coreApi = {
      listNamespacedPod: jest.fn(async () => ({
        items: pods.map((p) => ({
          metadata: { name: p.name, creationTimestamp: p.created },
          status: { phase: p.phase },
        })),
      })),
      deleteNamespacedPod: jest.fn(async ({ name }: { name: string }) => {
        deleted.push(name);
      }),
      createNamespacedPod: jest.fn(async () => ({})),
      readNamespacedPod: jest.fn(async () => ({
        status: { phase: 'Succeeded' },
      })),
      readNamespacedPodLog: jest.fn(async () => 'ok'),
    };
    const service = Object.create(
      KubernetesService.prototype,
    ) as KubernetesService;
    (service as unknown as { getKubeClient: () => unknown }).getKubeClient =
      () => ({ coreApi });
    return { service, deleted, coreApi };
  }

  it('clears the finished probes a run left behind, and only those', async () => {
    const { service, deleted } = build([
      {
        name: 'flui-node-probe-old-done',
        phase: 'Succeeded',
        created: minutesAgo(60),
      },
      {
        name: 'flui-node-probe-old-failed',
        phase: 'Failed',
        created: minutesAgo(30),
      },
      {
        name: 'flui-node-probe-fresh',
        phase: 'Succeeded',
        created: minutesAgo(2),
      },
      {
        name: 'flui-node-probe-running',
        phase: 'Running',
        created: minutesAgo(60),
      },
    ]);

    const out = await service.runImageOnNode('kubeconfig', 'node-1', {
      image: 'busybox',
      command: ['true'],
    });

    expect(out).toBe('ok');
    expect(deleted).toEqual(
      expect.arrayContaining([
        'flui-node-probe-old-done',
        'flui-node-probe-old-failed',
      ]),
    );
    expect(deleted).not.toContain('flui-node-probe-fresh');
    expect(deleted).not.toContain('flui-node-probe-running');
  });

  it('still runs the probe when the leftovers cannot be listed', async () => {
    const { service, coreApi } = build([]);
    coreApi.listNamespacedPod.mockRejectedValueOnce(new Error('forbidden'));
    await expect(
      service.runImageOnNode('kubeconfig', 'node-1', {
        image: 'busybox',
        command: ['true'],
      }),
    ).resolves.toBe('ok');
    expect(coreApi.createNamespacedPod).toHaveBeenCalled();
  });
});
