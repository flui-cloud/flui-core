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
