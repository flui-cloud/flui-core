jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { ProviderUseService } from './provider-use.service';

const all = (rows: object[] = []) => ({ find: jest.fn(async () => rows) });

function setup(
  there: {
    clusters?: object[];
    zones?: object[];
    mail?: object[];
    images?: object[];
    dnsKey?: boolean;
  } = {},
) {
  const clusters = all(there.clusters);
  const service = new ProviderUseService(
    clusters as never,
    all(there.zones) as never,
    all(there.mail) as never,
    all(there.images) as never,
    {
      getActiveCredentialMetadata: async () =>
        there.dnsKey ? { id: 'dns' } : null,
    } as never,
  );
  return { service, clusters };
}

const zone = {
  zoneName: 'example.com',
  dnsProvider: 'hetzner',
  replicas: [{ dnsProvider: 'scaleway' }],
};

describe('whether the key of a provider is still needed', () => {
  it('is not, when nothing works with it', async () => {
    const { service } = setup({ zones: [zone] });
    await expect(
      service.assertNotNeeded('vultr' as CloudProvider, 'Vultr'),
    ).resolves.toBeUndefined();
  });

  it('is, by the clusters that were not deleted', async () => {
    const { service, clusters } = setup({
      clusters: [
        { name: 'shop', clusterType: 'workload' },
        { name: 'lab', clusterType: 'workload' },
      ],
    });
    await expect(
      service.assertNotNeeded('vultr' as CloudProvider, 'Vultr'),
    ).rejects.toThrow('the clusters shop, lab');
    expect(clusters.find).toHaveBeenCalledWith({
      where: expect.objectContaining({ provider: 'vultr' }),
    });
  });

  it('is, always, where Flui itself runs', async () => {
    const { service } = setup({
      clusters: [{ name: 'home', clusterType: 'control' }],
    });
    await expect(
      service.assertNotNeeded(CloudProvider.HETZNER, 'Hetzner'),
    ).rejects.toThrow('Flui itself runs on Hetzner');
  });

  it.each([CloudProvider.HETZNER, CloudProvider.SCALEWAY])(
    'is, by the domains and their copies at %s without a key of their own',
    async (provider) => {
      await expect(
        setup({ zones: [zone] }).service.assertNotNeeded(provider, 'X'),
      ).rejects.toThrow('the domain example.com');
      await expect(
        setup({ zones: [zone], dnsKey: true }).service.assertNotNeeded(
          provider,
          'X',
        ),
      ).resolves.toBeUndefined();
    },
  );

  it('is, at Scaleway, by mail and by the images', async () => {
    const there = {
      mail: [
        {
          label: 'Invites',
          provider: 'scaleway-tem',
          credentialSource: 'scaleway-compute',
        },
        { label: 'News', provider: 'brevo', credentialSource: 'inline' },
      ],
      images: [
        {
          provider: 'scaleway_object_storage',
          providerResources: { policy: 'p' },
        },
        { provider: 'hetzner_object_storage', providerResources: {} },
      ],
    };
    await expect(
      setup(there).service.assertNotNeeded(CloudProvider.SCALEWAY, 'Scaleway'),
    ).rejects.toThrow(
      'the mail connection Invites, the storage of the image registry',
    );
    await expect(
      setup(there).service.assertNotNeeded(CloudProvider.HETZNER, 'Hetzner'),
    ).resolves.toBeUndefined();
  });
});
