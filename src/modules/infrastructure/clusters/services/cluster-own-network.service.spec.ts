import { CloudProvider } from '../../../providers/enums/cloud-provider.enum';
import { ClusterOwnNetworkService } from './cluster-own-network.service';

jest.mock('../../../common/leadership/advisory-lock', () => {
  let last: Promise<unknown> = Promise.resolve();
  return {
    withAdvisoryLockWaiting: (
      _: unknown,
      __: string,
      work: () => Promise<unknown>,
    ) => (last = last.then(work, work)),
  };
});

const VULTR = 'vultr' as CloudProvider;
const shop = {
  id: 'c1',
  name: 'shop',
  provider: VULTR,
  region: 'ams',
  metadata: { vnetConfig: { vnetId: 'n1' } },
};

function build({
  topology = { scope: 'regional', zones: [], supportsSubnets: false } as object,
  saved = [] as object[],
  others = [] as object[],
  occupied = [] as string[],
  can = true,
  flui = false,
} = {}) {
  const vnets = {
    createVNet: jest.fn(async (dto: { name: string; subnets: object[] }) => ({
      id: 'n1',
      name: dto.name,
      subnets: dto.subnets.map((one) => ({ id: 's1', ...one })),
    })),
    deleteVNet: jest.fn(async () => undefined),
    getOccupiedSubnets: jest.fn(async () => ({ cidrs: occupied })),
  };
  const networks = {
    find: async () => saved,
    findOne: async () => saved[0] ?? null,
    save: jest.fn(async (x: object) => x),
  };
  const service = new ClusterOwnNetworkService(
    { find: async () => others } as never,
    networks as never,
    vnets as never,
    {
      getCapabilitiesService: () => ({
        getStaticCapabilities: () => ({
          vnetTopology: topology,
          supportsFluiManagedVNet: flui,
        }),
      }),
    } as never,
    { getProvider: () => (can ? { createVNet: jest.fn() } : {}) } as never,
    {} as never,
  );
  return { service, vnets, networks };
}

const built = { id: 'n1', name: 'shop-network', ipRange: '10.1.0.0/16' };
const ours = { ...built, metadata: { builtForCluster: true } };

describe('ClusterOwnNetworkService', () => {
  it('builds only where the provider has networks and Flui does not make its own', () => {
    expect(build().service.canBuild(VULTR)).toBe(true);
    expect(build({ can: false }).service.canBuild(VULTR)).toBe(false);
    expect(build({ flui: true }).service.canBuild(VULTR)).toBe(false);
    expect(build({ topology: null as never }).service.canBuild(VULTR)).toBe(
      false,
    );
  });

  it('puts the network where the servers go, over a range nobody has', async () => {
    const { service, vnets } = build({
      saved: [{ ipRange: '10.1.0.0/16' }],
      occupied: ['10.2.0.0/20'],
    });
    await expect(service.build(shop)).resolves.toEqual({
      vnetId: 'n1',
      subnetId: 's1',
      ipRange: '10.3.0.0/16',
    });
    expect(vnets.createVNet).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'shop-network',
        provider: 'vultr',
        networkZone: 'ams',
        subnets: [{ networkZone: 'ams', ipRange: '10.3.0.0/16' }],
        metadata: { clusterId: 'c1', builtForCluster: true },
      }),
    );
  });

  it('gives two clusters created together a range each', async () => {
    const { service, vnets, networks } = build();
    const saved: object[] = [];
    networks.find = async () => [...saved];
    vnets.createVNet.mockImplementation((async (dto: { name: string }) => {
      await new Promise((later) => setImmediate(later));
      saved.push(dto);
      return { id: 'n', name: dto.name, subnets: [{ id: 's', ipRange: '' }] };
    }) as never);
    const both = await Promise.all([service.build(shop), service.build(shop)]);
    expect(both.map(({ ipRange }) => ipRange)).toEqual([
      '10.1.0.0/16',
      '10.2.0.0/16',
    ]);
  });

  it('takes the zone that covers the region, and a part of the network', async () => {
    const { service, vnets } = build({
      topology: {
        scope: 'regional',
        zones: [{ id: 'europe', coveredRegions: ['ams'] }],
        supportsSubnets: true,
      },
    });
    await service.build(shop);
    expect(vnets.createVNet).toHaveBeenCalledWith(
      expect.objectContaining({
        networkZone: 'europe',
        subnets: [{ networkZone: 'europe', ipRange: '10.1.0.0/24' }],
      }),
    );
  });

  it('removes what it built', async () => {
    const { service, vnets } = build({ saved: [ours] });
    await expect(service.remove(shop)).resolves.toBeNull();
    expect(vnets.deleteVNet).toHaveBeenCalledWith('n1');
  });

  it('leaves alone a network a person chose, and one another cluster is on', async () => {
    const chosen = build({ saved: [built] });
    const shared = build({
      saved: [ours],
      others: [{ metadata: { vnetConfig: { vnetId: 'n1' } } }],
    });
    await expect(chosen.service.remove(shop)).resolves.toBeNull();
    await expect(shared.service.remove(shop)).resolves.toBeNull();
    expect(chosen.vnets.deleteVNet).not.toHaveBeenCalled();
    expect(shared.vnets.deleteVNet).not.toHaveBeenCalled();
  });

  it('names the network the provider would not remove', async () => {
    const { service, vnets } = build({ saved: [ours] });
    vnets.deleteVNet.mockRejectedValue(new Error('still in use'));
    await expect(service.remove(shop)).resolves.toBe('shop-network');
  });
});
