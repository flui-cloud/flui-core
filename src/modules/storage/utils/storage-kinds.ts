import { ValidateBy, ValidationOptions } from 'class-validator';
import { StorageBackendProvider } from '../enums/storage-backend-provider.enum';

const OF_A_PROVIDER = /^([a-z][a-z0-9-]*)_object_storage$/;

const added = new Set<StorageBackendProvider>();

/** How the storage of a provider is saved, whether Flui has code for it or not. */
export function storageKindOf(provider: string): StorageBackendProvider {
  return `${provider}_object_storage` as StorageBackendProvider;
}

/** Whose storage it is; null for one that can be anywhere. */
export function providerOfStorage(kind: string): string | null {
  return OF_A_PROVIDER.exec(kind)?.[1] ?? null;
}

/** The storage of a provider this installation has because its module is here. */
export function addStorageKind(provider: string): StorageBackendProvider {
  const kind = storageKindOf(provider);
  if (!providerOfStorage(kind)) {
    throw new Error(`"${provider}" cannot name a storage`);
  }
  added.add(kind);
  return kind;
}

export function addedStorageKinds(): StorageBackendProvider[] {
  return [...added];
}

export function knownStorageKinds(): StorageBackendProvider[] {
  return [...new Set([...Object.values(StorageBackendProvider), ...added])];
}

export function isStorageKind(kind: unknown): kind is StorageBackendProvider {
  return knownStorageKinds().includes(kind as StorageBackendProvider);
}

/** In place of the validator for an enum, which knows nothing of modules. */
export function IsStorageKind(options?: ValidationOptions) {
  return ValidateBy(
    {
      name: 'isStorageKind',
      validator: {
        validate: isStorageKind,
        defaultMessage: (args) =>
          `${args?.property} must be one of: ${knownStorageKinds().join(', ')}`,
      },
    },
    options,
  );
}
