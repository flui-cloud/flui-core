jest.mock('@kubernetes/client-node', () => ({}));
import {
  PLATFORM_SECRETS_FILE,
  PlatformAddressService,
} from './platform-address.service';

describe('PlatformAddressService', () => {
  const access = {
    masterAccess: jest.fn(async () => ({ kubeconfig: 'kc', node: 'master-1' })),
  };

  it('writes the addresses into the file the cluster recreates its configuration from', async () => {
    const master = {
      replaceSecretValues: jest.fn(async () => ['API_BASE_URL']),
    };
    const service = new PlatformAddressService(
      master as never,
      access as never,
    );
    const values = {
      API_BASE_URL: 'https://api.example.com',
      OIDC_ISSUER: 'https://auth.example.com',
    };

    expect(await service.declare('c1', values)).toEqual({ declared: true });
    expect(access.masterAccess).toHaveBeenCalledWith('c1');
    expect(master.replaceSecretValues).toHaveBeenCalledWith(
      'kc',
      'master-1',
      PLATFORM_SECRETS_FILE,
      values,
    );
  });

  it('says why when the file cannot take them, and never throws', async () => {
    const master = {
      replaceSecretValues: jest.fn(async () => {
        throw new Error(
          '00-secrets.yaml on the master does not carry MISSING FRONTEND_URL',
        );
      }),
    };
    const service = new PlatformAddressService(
      master as never,
      access as never,
    );
    expect(await service.declare('c1', { FRONTEND_URL: 'x' })).toEqual({
      declared: false,
      reason: expect.stringContaining('FRONTEND_URL'),
    });
  });
});
