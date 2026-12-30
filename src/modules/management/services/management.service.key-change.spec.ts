jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ManagementService } from './management.service';
import { onProviderKeyChanged } from '../../credentials/credentials-version';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { CredentialType } from '../entities/credentials.entity';

it('tells whoever copied the account key that it was replaced, once the new one is saved', async () => {
  const order: string[] = [];
  const service = new ManagementService(
    {
      getProvider: async () => ({
        displayName: 'Hetzner',
        capabilities: { credentialType: 'api_key' },
      }),
    } as never,
    { isHostedMode: () => false } as never,
    {
      findByProvider: async () => ({ id: 'p', provider: 'hetzner' }),
      update: async () => ({ id: 'p', provider: 'hetzner' }),
    } as never,
    {
      deleteActiveProviderCredentials: async () => undefined,
      createApiToken: async () => order.push('saved'),
      getActiveCredentialMetadata: async () => null,
      getActiveApiToken: async () => 'token',
    } as never,
    {} as never,
    {
      getCapabilitiesService: () => ({
        validateCredentials: async () => ({ success: true }),
      }),
    } as never,
    { buildKey: () => 'k', delete: async () => undefined } as never,
  );
  const stop = onProviderKeyChanged((p) => order.push(`changed ${p}`));
  await service
    .rotateProviderCredentials(CloudProvider.HETZNER, {
      provider: CloudProvider.HETZNER,
      type: CredentialType.API_KEY,
      apiKey: 'new',
    } as never)
    .finally(stop);
  expect(order).toEqual(['saved', 'changed hetzner']);
});
