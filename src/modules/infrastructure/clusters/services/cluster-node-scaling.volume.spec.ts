jest.mock('@kubernetes/client-node', () => ({}));

import { ClusterNodeScalingService } from './cluster-node-scaling.service';

function growing(volumes: object[] | null) {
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
          expandVolume: async () => ({}),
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
    grow: () => service.expandSharedVolume('c1', { targetSizeGb: 30 } as never),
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
});
