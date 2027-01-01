jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ManagementService } from './management.service';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { CredentialType } from '../entities/credentials.entity';
import { ProviderStatus } from '../entities/provider-status.enum';

const provider = CloudProvider.HETZNER;

function setup(good = true, assertNotNeeded = async () => undefined) {
  const configurations: any[] = [];
  const keys: string[] = [];
  const service = new ManagementService(
    {
      getProvider: async () => ({ displayName: 'Hetzner', capabilities: {} }),
    } as never,
    { isHostedMode: () => false } as never,
    {
      findByProvider: async () => configurations[0] ?? null,
      findById: async (id: string) =>
        configurations.find((c) => c.id === id) ?? null,
      create: async (values: object) => {
        configurations.push({ id: 'new', ...values });
        return configurations.at(-1);
      },
      delete: async (id: string) => {
        configurations.splice(
          configurations.findIndex((c) => c.id === id),
          1,
        );
      },
    } as never,
    {
      deleteActiveProviderCredentials: async () => void keys.splice(0),
      createApiToken: async ({ token }: { token: string }) => keys.push(token),
      getActiveCredentialMetadata: async () => null,
      getActiveApiToken: async () => keys[0],
    } as never,
    { getProvider: () => ({}) } as never,
    {
      getCapabilitiesService: () => ({
        validateCredentials: async () =>
          good
            ? { success: true }
            : { success: false, message: 'Hetzner refused this key' },
      }),
    } as never,
    {
      buildKey: () => 'k',
      delete: async () => undefined,
      deletePattern: async () => undefined,
    } as never,
    { assertNotNeeded } as never,
  );
  const connect = (apiKey: string) =>
    service.configureProvider({
      provider,
      credentials: { provider, type: CredentialType.API_KEY, apiKey },
      enabledRegions: ['nbg1'],
    } as never);
  return { service, configurations, keys, connect };
}

describe('connecting a provider', () => {
  it('saves nothing of a key the provider refuses', async () => {
    const { connect, configurations, keys } = setup(false);
    await expect(connect('wrong')).rejects.toThrow('Hetzner refused this key');
    expect(configurations).toEqual([]);
    expect(keys).toEqual([]);
  });

  it('takes the place of a first try that failed', async () => {
    const { connect, configurations, keys } = setup();
    configurations.push({
      id: 'old',
      provider,
      status: ProviderStatus.ERROR,
      isActive: false,
    });
    keys.push('wrong');
    await connect('right');
    expect(configurations).toEqual([
      expect.objectContaining({
        id: 'new',
        status: ProviderStatus.ACTIVE,
        isActive: true,
      }),
    ]);
    expect(keys).toEqual(['right']);
  });

  it.each([
    { status: ProviderStatus.ACTIVE, isActive: true },
    { status: ProviderStatus.DISABLED, isActive: false },
  ])('leaves one that is $status as it is', async (state) => {
    const { connect, configurations, keys } = setup();
    configurations.push({ id: 'old', provider, ...state });
    keys.push('first');
    await expect(connect('second')).rejects.toThrow('already configured');
    expect(keys).toEqual(['first']);
  });

  it('deletes the key with the provider', async () => {
    const { service, connect, configurations, keys } = setup();
    await connect('first');
    await service.removeProviderConfiguration('new');
    expect(configurations).toEqual([]);
    expect(keys).toEqual([]);
  });

  it('keeps both while something needs the key', async () => {
    const { service, connect, configurations, keys } = setup(true, async () => {
      throw new Error('Flui still needs the key');
    });
    await connect('first');
    await expect(service.removeProviderConfiguration('new')).rejects.toThrow(
      'Flui still needs the key',
    );
    expect(configurations).toHaveLength(1);
    expect(keys).toEqual(['first']);
  });
});
