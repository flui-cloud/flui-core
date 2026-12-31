jest.mock('@kubernetes/client-node', () => ({}));

import { ClusterNodeScalingService } from './cluster-node-scaling.service';

function growing(volumes: object[] | null) {
  const expandVolume = jest.fn(async () => ({}));
  const runResizeFsJob = jest.fn(async () => undefined);
  const service = Object.assign(
    Object.create(ClusterNodeScalingService.prototype),
    {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      clusterRepository: {
        findOne: async () => ({
          id: 'c1',
          provider: 'vultr',
          region: 'ams',
          sharedStorageVolumeId: 'v-1',
          sharedStorageVolumeSizeGb: 20,
        }),
        save: async () => undefined,
      },
      operationRepository: {
        create: (row: object) => row,
        save: async (row: object) => ({ id: 'op', ...row }),
        findOne: async () => null,
      },
      providerFactory: {
        getProvider: () => ({
          expandVolume,
          ...(volumes && {
            listFluiManagedVolumes: jest.fn(async () => volumes),
          }),
        }),
      },
      billingIntervals: { openVolumeInterval: async () => undefined },
      runResizeFsJob,
    },
  ) as ClusterNodeScalingService;
  return {
    runResizeFsJob,
    expandVolume,
    grow: (targetSizeGb = 30) =>
      service.expandSharedVolume('c1', { targetSizeGb } as never),
  };
}

describe('growing the shared disk', () => {
  it('looks for it where the provider says Linux shows it', async () => {
    const t = growing([
      { volumeId: 'v-2', device: '/dev/other' },
      { volumeId: 'v-1', device: '/dev/disk/by-id/virtio-abc' },
    ]);
    await t.grow();
    expect(t.runResizeFsJob).toHaveBeenCalledWith(
      expect.anything(),
      '/dev/disk/by-id/virtio-abc',
    );
  });

  it('goes by the volume id where the provider says nothing', async () => {
    const t = growing(null);
    await t.grow();
    expect(t.runResizeFsJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('v-1'),
    );
  });

  it('at the size it already has, only makes the server use it all', async () => {
    const t = growing(null);
    await t.grow(20);
    expect(t.expandVolume).not.toHaveBeenCalled();
    expect(t.runResizeFsJob).toHaveBeenCalled();
    await expect(t.grow(19)).rejects.toThrow('can only grow');
  });

  it('runs on a cluster that does not hold Flui itself', async () => {
    const applyManifest = jest.fn(async (..._: string[]) => undefined);
    const getResource = jest.fn(async () => ({ status: { succeeded: 1 } }));
    const service = Object.assign(
      Object.create(ClusterNodeScalingService.prototype),
      {
        logger: { log: jest.fn() },
        encryptionService: { decrypt: () => 'kubeconfig' },
        kubernetesService: { applyManifest, getResource },
      },
    );
    await service.runResizeFsJob(
      {
        id: 'c1',
        kubeconfigEncrypted: 'x',
        sharedStorageVolumeId: 'v-1',
        nodes: [{ nodeType: 'master', serverName: 'm' }],
      },
      '/dev/sdb',
    );
    expect(applyManifest.mock.calls[0][1]).toContain(
      'namespace: flui-local-storage',
    );
  });
});
