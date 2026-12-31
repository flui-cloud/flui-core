jest.mock('@kubernetes/client-node', () => ({}));

import { HetznerProviderService } from './hetzner-provider.service';

describe('HetznerProviderService.detachVolume', () => {
  function build(server: number | null) {
    const service = Object.create(
      HetznerProviderService.prototype,
    ) as HetznerProviderService;
    const detachVolume = jest
      .fn()
      .mockResolvedValue({ data: { action: { id: 7 } } });
    Object.assign(service, {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      createVolumesApi: async () => ({
        getVolume: async () => ({ data: { volume: { server } } }),
      }),
      createVolumeActionsApi: async () => ({ detachVolume }),
    });
    return { service, detachVolume };
  }

  it('asks nothing of a volume its server already left behind', async () => {
    const { service, detachVolume } = build(null);
    await expect(service.detachVolume('12')).resolves.toEqual({});
    expect(detachVolume).not.toHaveBeenCalled();
  });

  it('detaches one that is still on a server', async () => {
    const { service, detachVolume } = build(3);
    await expect(service.detachVolume('12')).resolves.toEqual({ actionId: 7 });
    expect(detachVolume).toHaveBeenCalledWith(12);
  });
});
