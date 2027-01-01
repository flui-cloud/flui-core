import { ValidateBy, ValidationOptions } from 'class-validator';
import { StorageBackendProvider } from '../enums/storage-backend-provider.enum';

const OF_A_PROVIDER = /^([a-z][a-z0-9-]*)_object_storage$/;

/** How the API describes one: the list depends on the modules installed. */
export const STORAGE_KIND_WORDS =
  'Whose storage it is, as `GET /backup-destinations/presets` lists them';

/** What Flui has to know about a storage it has no code for. */
export interface StorageFacts {
  name: string;
  forcePathStyle: boolean;
  /** Published, per GB and month, before tax. */
  price?: {
    perGbMonth: Record<string, string>;
    defaultRegion: string;
    currency: string;
    source: string;
  };
}

const added = new Map<StorageBackendProvider, StorageFacts>();

/** How the storage of a provider is saved, whether Flui has code for it or not. */
export function storageKindOf(provider: string): StorageBackendProvider {
  return `${provider}_object_storage` as StorageBackendProvider;
}

/** Whose storage it is; null for one that can be anywhere. */
export function providerOfStorage(kind: string): string | null {
  return OF_A_PROVIDER.exec(kind)?.[1] ?? null;
}

/** The storage of a provider this installation has because its module is here. */
export function addStorageKind(
  provider: string,
  facts: StorageFacts,
): StorageBackendProvider {
  const kind = storageKindOf(provider);
  if (!providerOfStorage(kind)) {
    throw new Error(`"${provider}" cannot name a storage`);
  }
  added.set(kind, facts);
  return kind;
}

export function addedStorageKinds(): StorageBackendProvider[] {
  return [...added.keys()];
}

export function storageFacts(kind: string): StorageFacts | undefined {
  return added.get(kind as StorageBackendProvider);
}

export function knownStorageKinds(): StorageBackendProvider[] {
  return [
    ...new Set([...Object.values(StorageBackendProvider), ...added.keys()]),
  ];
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
