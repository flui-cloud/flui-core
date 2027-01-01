jest.mock('../../access/services/access.service', () => ({
  AccessService: class {},
}));

import { ManagementService } from './management.service';
import { CacheService } from 'src/modules/common/cache/cache.service';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';

describe('ManagementService node sizes cache', () => {
  const nodeSize = {
    id: 'DEV1-S',
    architecture: 'x86',
    availability: [],
    prices: [{ location: 'fr-par', priceHourly: { net: '0.01' } }],
  };

  function build(
    getNodeSizes: jest.Mock,
    versioned: { version?: string } = {},
  ) {
    const store = new Map<string, unknown>();
    const cacheManager = {
      get: jest.fn(async (key: string) => store.get(key)),
      set: jest.fn(async (key: string, value: unknown) => {
        store.set(key, value);
      }),
      del: jest.fn(async (key: string) => {
        store.delete(key);
      }),
    };
    const cache = new CacheService(cacheManager as any, null);
    const providerFactory = {
      getProvider: jest.fn(() => ({
        getNodeSizes,
        get catalogueVersion() {
          return versioned.version;
        },
      })),
    };
    const capabilitiesFactory = {
      getCapabilitiesService: jest.fn(() => ({
        getStaticCapabilities: () => ({ hasLiveAvailability: false }),
      })),
    };
    const service = new ManagementService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      providerFactory as any,
      capabilitiesFactory as any,
      cache,
      {} as any,
    );
    return { service, store };
  }

  it('asks the provider again after an empty catalog instead of serving it from cache', async () => {
    const getNodeSizes = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([nodeSize]);
    const { service } = build(getNodeSizes);

    await expect(service.getNodeSizes(CloudProvider.SCALEWAY)).resolves.toEqual(
      [],
    );
    await expect(service.getNodeSizes(CloudProvider.SCALEWAY)).resolves.toEqual(
      [nodeSize],
    );
    expect(getNodeSizes).toHaveBeenCalledTimes(2);
  });

  it('asks again when the prices could not be read', async () => {
    const getNodeSizes = jest
      .fn()
      .mockResolvedValueOnce([{ ...nodeSize, prices: [] }])
      .mockResolvedValueOnce([nodeSize]);
    const { service } = build(getNodeSizes);

    await service.getNodeSizes(CloudProvider.SCALEWAY);
    await expect(service.getNodeSizes(CloudProvider.SCALEWAY)).resolves.toEqual(
      [nodeSize],
    );
  });

  it('serves a non-empty catalog from cache', async () => {
    const getNodeSizes = jest.fn().mockResolvedValue([nodeSize]);
    const { service } = build(getNodeSizes);

    await service.getNodeSizes(CloudProvider.SCALEWAY);
    await service.getNodeSizes(CloudProvider.SCALEWAY);

    expect(getNodeSizes).toHaveBeenCalledTimes(1);
  });

  it('reads the catalog again once the module of the provider is updated', async () => {
    const getNodeSizes = jest.fn().mockResolvedValue([nodeSize]);
    const module = { version: '0.1.0' };
    const { service } = build(getNodeSizes, module);

    await service.getNodeSizes('azure' as CloudProvider);
    module.version = '0.1.1';
    await service.getNodeSizes('azure' as CloudProvider);

    expect(getNodeSizes).toHaveBeenCalledTimes(2);
  });

  it('reads one place at a time from a module, and everything from the others', async () => {
    const getNodeSizes = jest.fn().mockResolvedValue([nodeSize]);
    const module: { version?: string } = { version: '0.1.0' };
    const { service } = build(getNodeSizes, module);

    await service.getNodeSizes('azure' as CloudProvider, 'westeurope');
    await service.getNodeSizes('azure' as CloudProvider, 'westeurope');
    await service.getNodeSizes('azure' as CloudProvider, 'italynorth');
    module.version = undefined;
    await service.getNodeSizes('azure' as CloudProvider, 'westeurope');

    expect(getNodeSizes.mock.calls).toEqual([
      [false, 'westeurope'],
      [false, 'italynorth'],
      [false, undefined],
    ]);
  });

  it('drops the cached catalog when asked to', async () => {
    const getNodeSizes = jest.fn().mockResolvedValue([nodeSize]);
    const { service, store } = build(getNodeSizes);

    await service.getNodeSizes(CloudProvider.SCALEWAY);
    await service.clearNodeSizesCache(CloudProvider.SCALEWAY);

    expect(store.size).toBe(0);
  });

  describe('architecture', () => {
    const arm = { id: 'COPARM1-2C-8G', architecture: 'arm', availability: [] };

    it('lists every architecture, each named', async () => {
      const { service } = build(jest.fn().mockResolvedValue([nodeSize, arm]));

      await expect(
        service.getNodeSizes(CloudProvider.SCALEWAY),
      ).resolves.toEqual([nodeSize, arm]);
    });
  });
});
