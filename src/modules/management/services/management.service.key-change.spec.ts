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
    { getProvider: () => ({}) } as never,
    {
      getCapabilitiesService: () => ({
        validateCredentials: async () => ({ success: true }),
      }),
    } as never,
    {
      buildKey: () => 'k',
      delete: async () => undefined,
      deletePattern: async () => undefined,
    } as never,
    {} as never,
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

it('keeps the fields a provider module asked for, together', async () => {
  const createCredentialFields = jest.fn();
  const fields = { tenant: 't', clientSecret: 's' };
  const validateCredentials = jest.fn(async () => ({ success: true }));
  const service = new ManagementService(
    {
      getProvider: async () => ({ displayName: 'Azure', capabilities: {} }),
    } as never,
    { isHostedMode: () => false } as never,
    {
      findByProvider: async () => ({ id: 'p', provider: 'azure' }),
      update: async () => ({ id: 'p', provider: 'azure' }),
    } as never,
    {
      deleteActiveProviderCredentials: async () => undefined,
      createCredentialFields,
      getActiveCredentialMetadata: async () => null,
    } as never,
    { getProvider: () => ({}) } as never,
    { getCapabilitiesService: () => ({ validateCredentials }) } as never,
    {
      buildKey: () => 'k',
      delete: async () => undefined,
      deletePattern: async () => undefined,
    } as never,
    {} as never,
  );
  await service.rotateProviderCredentials(
    'azure' as CloudProvider,
    {
      provider: 'azure',
      type: CredentialType.FIELDS,
      fields,
    } as never,
  );
  expect(validateCredentials).toHaveBeenCalledWith(
    expect.objectContaining({ fields }),
  );
  expect(createCredentialFields).toHaveBeenCalledWith(
    expect.objectContaining({ provider: 'azure', fields }),
  );
});
