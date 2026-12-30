import { Logger } from '@nestjs/common';
import { VNetsService } from './vnets.service';

function world(fails: 'network' | 'subnets') {
  const refuse = () => Promise.reject(new Error('database gone'));
  const provider = {
    createVNet: jest.fn(async () => ({
      vnetId: 'at-provider',
      ipRange: '10.1.0.0/16',
      subnets: [{ id: 's', ipRange: '10.1.0.0/24' }],
    })),
    deleteVNet: jest.fn(async () => ({})),
  };
  const networks = {
    create: (x: object) => x,
    save:
      fails === 'network' ? refuse : async (x: object) => ({ ...x, id: 'n1' }),
    delete: jest.fn(async () => undefined),
  };
  const service = new VNetsService(
    networks as never,
    { create: (x: object) => x, save: refuse } as never,
    {} as never,
    { getProvider: () => provider } as never,
    {
      getCapabilitiesService: () => ({ getStaticCapabilities: () => ({}) }),
    } as never,
  );
  const create = () =>
    service.createVNet({
      name: 'shop',
      provider: 'hetzner',
      ipRange: '10.1.0.0/16',
    } as never);
  return { provider, networks, create };
}

describe('a network that could not be written down', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('does not stay at the provider', async () => {
    const { provider, networks, create } = world('network');
    await expect(create()).rejects.toThrow('database gone');
    expect(provider.deleteVNet).toHaveBeenCalledWith('at-provider');
    expect(networks.delete).not.toHaveBeenCalled();
  });

  it('does not stay half written either', async () => {
    const { provider, networks, create } = world('subnets');
    await expect(create()).rejects.toThrow('database gone');
    expect(provider.deleteVNet).toHaveBeenCalledWith('at-provider');
    expect(networks.delete).toHaveBeenCalledWith('n1');
  });
});
