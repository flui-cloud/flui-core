import { CloudProvider } from 'src/modules/providers/enums/cloud-provider.enum';
import { nodeSizesFromProvider } from './node-sizes-from-provider';

const appWith = (service: Record<string, unknown>) =>
  ({ get: () => ({ getProvider: () => service }) }) as never;

describe('nodeSizesFromProvider', () => {
  it('asks the provider itself, bypassing any cache', async () => {
    const getNodeSizes = jest.fn(async () => [{ id: 'cx23' }]);
    await expect(
      nodeSizesFromProvider(appWith({ getNodeSizes }), CloudProvider.HETZNER),
    ).resolves.toEqual([{ id: 'cx23' }]);
    expect(getNodeSizes).toHaveBeenCalledWith(true);
  });

  it('says so when the provider lists no server types', async () => {
    await expect(
      nodeSizesFromProvider(appWith({}), CloudProvider.BYOS),
    ).rejects.toThrow(/does not list its server types/);
  });
});
