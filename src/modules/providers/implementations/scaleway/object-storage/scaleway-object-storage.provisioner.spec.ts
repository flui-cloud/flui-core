import { ScalewayObjectStorageProvisioner } from './scaleway-object-storage.provisioner';
import { CredentialPurpose } from '../../../../access/enums/credential-purpose.enum';
import { CredentialType } from '../../../../management/entities/credentials.entity';

const token = (name: string) => ({
  id: name,
  credential_type: CredentialType.ACCESS_KEY_SECRET,
  encrypted_access_key: `${name}-access`,
  encrypted_token: `${name}-secret`,
});

function make(saved: Partial<Record<CredentialPurpose, unknown[]>>) {
  const s3 = {
    testConnection: jest.fn(async () => ({ healthy: true })),
    ensureBucket: jest.fn(async () => true),
  };
  return new ScalewayObjectStorageProvisioner(
    {
      findByProviderAndPurpose: jest.fn(
        async (_provider: string, purpose: CredentialPurpose) =>
          saved[purpose] ?? [],
      ),
    } as never,
    { decryptKeyFromString: (v: string) => v } as never,
    s3 as never,
  );
}

const INPUT = { userId: 'u-1', clusterId: 'c-1' };

describe('the key Scaleway backups are written with', () => {
  it('is the storage key when one is connected, never the account key', async () => {
    const provisioner = make({
      [CredentialPurpose.COMPUTE]: [token('account')],
      [CredentialPurpose.OBJECT_STORAGE]: [
        { ...token('storage'), settings: { region: 'nl-ams' } },
      ],
    });
    const result = await provisioner.provisionDestination(INPUT);
    expect(result.accessKey).toBe('storage-access');
    expect(result.secretKey).toBe('storage-secret');
    expect(result.endpoint).toBe('https://s3.nl-ams.scw.cloud');
    expect(result.alreadyExisted).toBe(false);
    expect(await provisioner.isReady('u-1')).toEqual({ ready: true });
  });

  it('is still the account key without one, and says what that means', async () => {
    const provisioner = make({
      [CredentialPurpose.COMPUTE]: [token('account')],
    });
    const result = await provisioner.provisionDestination(INPUT);
    expect(result.accessKey).toBe('account-access');
    expect(await provisioner.isReady('u-1')).toEqual({
      ready: true,
      warning: expect.stringContaining(
        'flui provider connect scaleway --for storage',
      ),
    });
  });

  it('is enough on its own, with no account key saved', async () => {
    const provisioner = make({
      [CredentialPurpose.OBJECT_STORAGE]: [token('storage')],
    });
    expect((await provisioner.isReady('u-1')).ready).toBe(true);
  });

  it('is asked for when nothing is connected', async () => {
    expect(await make({}).isReady('u-1')).toMatchObject({
      ready: false,
      reason: 'CONNECT_SCALEWAY_REQUIRED',
    });
  });
});
