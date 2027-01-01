import { validateSync } from 'class-validator';
import { StorageBackendProvider } from '../enums/storage-backend-provider.enum';
import { offClusterStorage } from './backup-storage-preference';
import { cloudFamilyOfStorage } from './storage-cloud-family';
import {
  IsStorageKind,
  addStorageKind,
  knownStorageKinds,
  providerOfStorage,
  storageFacts,
  storageKindOf,
} from './storage-kinds';

class Asked {
  @IsStorageKind()
  provider!: string;
}

const ACME = { name: 'Acme Storage', forcePathStyle: false };

const refused = (provider: unknown) =>
  validateSync(Object.assign(new Asked(), { provider })).length > 0;

describe('the kinds of storage this installation knows', () => {
  it('takes the one of a module only once it is here', () => {
    expect(refused('acme_object_storage')).toBe(true);
    expect(offClusterStorage('hetzner')).not.toContain('acme_object_storage');

    expect(addStorageKind('acme', ACME)).toBe('acme_object_storage');
    addStorageKind('acme', ACME);

    expect(refused('acme_object_storage')).toBe(false);
    expect(storageFacts('acme_object_storage')).toEqual(ACME);
    expect(storageFacts(StorageBackendProvider.MINIO)).toBeUndefined();
    expect(
      knownStorageKinds().filter((kind) => kind === storageKindOf('acme')),
    ).toHaveLength(1);
    expect(offClusterStorage('hetzner')).toContain('acme_object_storage');
    expect(offClusterStorage('acme')).not.toContain('acme_object_storage');
  });

  it('knows whose storage it is even when its module is gone', () => {
    expect(
      cloudFamilyOfStorage('gone_object_storage' as StorageBackendProvider),
    ).toBe('gone');
    expect(providerOfStorage(StorageBackendProvider.MINIO)).toBeNull();
    expect(providerOfStorage(StorageBackendProvider.GENERIC_S3)).toBeNull();
  });

  it('refuses what is not a name', () => {
    expect(refused(undefined)).toBe(true);
    expect(refused('Acme_object_storage')).toBe(true);
    expect(() => addStorageKind('Acme!', ACME)).toThrow(
      'cannot name a storage',
    );
  });
});
