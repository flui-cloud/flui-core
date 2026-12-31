import { DestinationPlacementValidator } from './destination-placement.validator';
import { placementOf } from '../utils/destination-placement.util';
import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';

describe('where a backup destination sits against its cluster', () => {
  const validator = (provider: StorageBackendProvider) =>
    new DestinationPlacementValidator(
      { findOne: async () => ({ id: 'c', provider: 'hetzner' }) } as any,
      { findById: async () => ({ id: 'd', name: 'store', provider }) } as any,
    );

  it('tells the three placements apart', () => {
    expect(
      placementOf('hetzner', StorageBackendProvider.SCALEWAY_OBJECT_STORAGE),
    ).toBe('off-provider');
    expect(
      placementOf('Hetzner', StorageBackendProvider.HETZNER_OBJECT_STORAGE),
    ).toBe('same-provider');
    expect(placementOf('hetzner', StorageBackendProvider.MINIO)).toBe(
      'unknown',
    );
    expect(
      placementOf(null, StorageBackendProvider.HETZNER_OBJECT_STORAGE),
    ).toBe('unknown');
  });

  it('refuses a destination at the cluster provider until the person accepts it, naming how', async () => {
    const v = validator(StorageBackendProvider.HETZNER_OBJECT_STORAGE);
    await expect(v.assertOffProvider('c', 'd')).rejects.toThrow(
      '--same-provider',
    );
    await expect(v.assertOffProvider('c', 'd', true)).resolves.toBeUndefined();
  });

  it('lets the platform backup run at the control cluster provider only once accepted', async () => {
    const v = validator(StorageBackendProvider.HETZNER_OBJECT_STORAGE);
    await expect(v.assertOffProviderStrict('hetzner', 'd')).rejects.toThrow(
      'flui backup policy accept-same-provider',
    );
    await expect(
      v.assertOffProviderStrict('hetzner', 'd', true),
    ).resolves.toBeUndefined();
  });

  it('no longer asks for an attestation before the platform backup writes to an endpoint Flui cannot place', async () => {
    const v = validator(StorageBackendProvider.MINIO);
    await expect(
      v.assertOffProviderStrict('hetzner', 'd'),
    ).resolves.toBeUndefined();
  });
});

describe('a generic bucket typed by hand', () => {
  const validator = (endpoint: string) =>
    new DestinationPlacementValidator(
      { findOne: async () => ({ id: 'c', provider: 'aws' }) } as any,
      {
        findById: async () => ({
          id: 'd',
          name: 'store',
          provider: StorageBackendProvider.GENERIC_S3,
          endpoint,
        }),
      } as any,
    );

  it('is refused on the cluster provider until accepted, and only there', async () => {
    const same = validator('https://s3.eu-west-1.amazonaws.com');
    await expect(same.assertOffProvider('c', 'd')).rejects.toThrow(
      '--same-provider',
    );
    await expect(
      validator('https://minio.example.org').assertOffProvider('c', 'd'),
    ).resolves.toBeUndefined();
  });

  it('does not stop a platform backup that was already writing there', async () => {
    await expect(
      validator('https://s3.eu-west-1.amazonaws.com').assertOffProviderStrict(
        'aws',
        'd',
      ),
    ).resolves.toBeUndefined();
  });

  it('keeps protecting new applications of a cluster already copied there', async () => {
    const typed = validator('https://s3.eu-west-1.amazonaws.com');
    await expect(
      typed.assertOffProvider('c', 'd', false, true),
    ).resolves.toBeUndefined();
  });
});

describe('a cluster protected to its own provider by storage type', () => {
  it('still needs the acceptance for a new application', async () => {
    const v = new DestinationPlacementValidator(
      { findOne: async () => ({ id: 'c', provider: 'hetzner' }) } as any,
      {
        findById: async () => ({
          id: 'd',
          name: 'store',
          provider: StorageBackendProvider.HETZNER_OBJECT_STORAGE,
        }),
      } as any,
    );
    await expect(v.assertOffProvider('c', 'd', false, true)).rejects.toThrow(
      '--same-provider',
    );
  });
});
