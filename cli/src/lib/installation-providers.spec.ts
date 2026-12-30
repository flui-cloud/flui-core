import { ApiError } from './api-client';
import {
  CredentialField,
  InstallationProviders,
  ProviderDefinition,
  savedCredentials,
} from './installation-providers';

const SCALEWAY: CredentialField[] = [
  { key: 'accessKey', label: 'Access Key ID', secret: false, required: true },
  { key: 'secretKey', label: 'Secret Key', secret: true, required: true },
];
const HETZNER: CredentialField[] = [
  { key: 'apiKey', label: 'API token', secret: true, required: true },
];

describe('the key saved in a profile', () => {
  it('is read in the fields the installation asks for', () => {
    expect(
      savedCredentials(
        { accessKey: 'SCWX', secretKey: 's3cr3t', projectId: 'p' },
        null,
        SCALEWAY,
      ),
    ).toEqual({ accessKey: 'SCWX', secretKey: 's3cr3t' });
  });

  it('is a saved token when the provider asks for a single field', () => {
    expect(savedCredentials(null, 'tok', HETZNER)).toEqual({ apiKey: 'tok' });
  });

  it('counts for nothing when a required field is missing', () => {
    expect(savedCredentials({ accessKey: 'SCWX' }, null, SCALEWAY)).toBeNull();
    expect(savedCredentials(null, null, HETZNER)).toBeNull();
  });
});

describe('connecting a provider to the installation', () => {
  const definition: ProviderDefinition = {
    id: 'scaleway',
    displayName: 'Scaleway',
    enabled: true,
    credentialFields: { type: 'access_key_secret', fields: SCALEWAY },
  };
  const values = { accessKey: 'SCWX', secretKey: 's3cr3t' };

  function api(validation: object) {
    return {
      get: jest.fn().mockResolvedValue([
        { id: 'fr-par', available: true },
        { id: 'nl-ams', available: false },
      ]),
      post: jest.fn((path: string) =>
        Promise.resolve(
          path.endsWith('/validate')
            ? validation
            : { provider: 'scaleway', enabledRegions: ['fr-par'] },
        ),
      ),
      put: jest.fn().mockResolvedValue({ provider: 'scaleway' }),
    };
  }

  it('sends the fields of a provider with its own names together', async () => {
    const client = api({ success: true });
    await new InstallationProviders(client as never).connect(
      { ...definition, credentialFields: { type: 'fields', fields: [] } },
      { tenant: 't' },
      { replace: false },
    );
    expect(client.post).toHaveBeenCalledWith(
      '/management/providers/scaleway/validate',
      { provider: 'scaleway', type: 'fields', fields: { tenant: 't' } },
    );
  });

  it('checks the key with the provider before the installation keeps it', async () => {
    const client = api({ success: false, message: 'Invalid secret key' });
    await expect(
      new InstallationProviders(client as never).connect(definition, values, {
        replace: false,
      }),
    ).rejects.toThrow('Invalid secret key');
    expect(client.post).toHaveBeenCalledTimes(1);
  });

  it('enables every region the provider offers when none is named', async () => {
    const client = api({ success: true });
    await new InstallationProviders(client as never).connect(
      definition,
      values,
      {
        replace: false,
      },
    );
    expect(client.post).toHaveBeenLastCalledWith(
      '/management/providers/scaleway/configure',
      expect.objectContaining({
        enabledRegions: ['fr-par'],
        credentials: expect.objectContaining({
          type: 'access_key_secret',
          ...values,
        }),
      }),
    );
  });

  it('replaces the key of a connected provider instead of configuring it again', async () => {
    const client = api({ success: true });
    await new InstallationProviders(client as never).connect(
      definition,
      values,
      {
        replace: true,
      },
    );
    expect(client.put).toHaveBeenCalledWith(
      '/management/providers/scaleway/credentials',
      expect.objectContaining(values),
    );
  });

  it('reads an unconfigured provider as absent, not as an error', async () => {
    const client = {
      get: jest.fn().mockRejectedValue(new ApiError('Not found', 404)),
    };
    await expect(
      new InstallationProviders(client as never).configuration('ovh'),
    ).resolves.toBeNull();
  });
});
