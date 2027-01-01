import {
  IObjectStoragePresetSource,
  ObjectStoragePreset,
} from '../../storage/interfaces/object-storage-preset.interface';
import { ProvisionerCapability } from '../../storage/interfaces/object-storage-provisioner.interface';
import { StorageFacts, storageKindOf } from '../../storage/utils/storage-kinds';
import { CloudProvider } from '../enums/cloud-provider.enum';
import {
  ObjectStorageKeyProfile,
  ObjectStorageKeyService,
} from '../object-storage-keys/object-storage-key.service';
import {
  BACKUP_BUCKETS,
  addressWith,
} from '../object-storage-keys/storage-key-form';
import {
  ConnectionForm,
  Descriptor,
  ObjectStorageRule,
  StorageLocation,
} from './contract.generated';
import { soundGuide } from './sound-guide';

/** Where a provider's own rules take a while to reach every server of it. */
const SETTLES_IN_MS = 20_000;

/** A storage whose key a person connects, as its module describes it. */
export interface ModuleStorage {
  provider: CloudProvider;
  name: string;
  forcePathStyle: boolean;
  connection: ConnectionForm;
  locations: StorageLocation[];
  defaultLocation: string;
  price?: ObjectStorageRule['price'];
}

/** Null when the module has none, or does not say enough to offer it. */
export function moduleStorageOf(descriptor: Descriptor): ModuleStorage | null {
  const rule = descriptor.objectStorage;
  if (rule?.provisioning !== 'key_required') return null;
  const { connection, locations = [], defaultLocation } = rule;
  const placed = locations.some(({ id }) => id === defaultLocation);
  const asked = new Set(connection?.fields.map(({ key }) => key));
  const paired = asked.has('accessKey') && asked.has('secretKey');
  if (!connection || !paired || !defaultLocation || !placed) return null;
  return {
    provider: descriptor.id as CloudProvider,
    name: rule.name ?? descriptor.name,
    forcePathStyle: rule.forcePathStyle,
    connection,
    locations,
    defaultLocation,
    price: rule.price,
  };
}

/** The key backups use at a provider that came as a module. */
export class ModuleStorageKeys extends ObjectStorageKeyService {
  protected readonly profile: ObjectStorageKeyProfile;

  constructor(
    storage: ModuleStorage,
    ...kept: ConstructorParameters<typeof ObjectStorageKeyService>
  ) {
    super(...kept);
    this.profile = profileOf(storage);
  }
}

function profileOf(storage: ModuleStorage): ObjectStorageKeyProfile {
  const { provider, name, locations, connection } = storage;
  const { guide, fields } = connection;
  return {
    cloud: provider,
    storage: storageKindOf(provider),
    name,
    slug: provider,
    defaultRegion: storage.defaultLocation,
    regions: locations.map((place) => ({
      id: place.id,
      name: place.name,
      price: priceOf(storage, place),
      ...(place.optIn ? { optIn: true } : {}),
    })),
    forcePathStyle: storage.forcePathStyle,
    endpointFor: (region, settings) =>
      addressWith(locationOf(storage, region).endpoint, settings),
    usesAccountKey: false,
    permissionHint: `It has to create, use and delete the buckets whose names start with ${BACKUP_BUCKETS}.`,
    labelFor: () => name,
    fields,
    guide: guide && soundGuide(guide) ? guide : undefined,
    settlesInMs: SETTLES_IN_MS,
    bucketPerRegion: true,
  };
}

/** What the rest of Flui reads about it. */
export function factsOf(storage: ModuleStorage): StorageFacts {
  const { name, forcePathStyle, price, locations, defaultLocation } = storage;
  return {
    name,
    forcePathStyle,
    ...(price
      ? {
          price: {
            currency: price.currency,
            source: `${price.source}, read on ${price.readOn}`,
            defaultRegion: defaultLocation,
            perGbMonth: Object.fromEntries(
              locations.flatMap(({ id, perGbMonth }) =>
                perGbMonth ? [[id, perGbMonth]] : [],
              ),
            ),
          },
        }
      : {}),
  };
}

export class ModuleStoragePreset implements IObjectStoragePresetSource {
  readonly provider = storageKindOf(this.storage.provider);

  constructor(private readonly storage: ModuleStorage) {}

  endpointFor(region: string): string {
    return locationOf(this.storage, region).endpoint;
  }

  describe(): ObjectStoragePreset {
    const { name, defaultLocation, forcePathStyle, locations } = this.storage;
    const price = priceOf(
      this.storage,
      locationOf(this.storage, defaultLocation),
    );
    return {
      provider: this.provider,
      label: name,
      description: [
        'Needs a key of its own, which opens only the backups.',
        ...(price ? [`From its price list: ${price}, before tax.`] : []),
      ].join(' '),
      defaultRegion: defaultLocation,
      defaultEndpoint: this.endpointFor(defaultLocation),
      forcePathStyle,
      usableForEtcdL1: false,
      provisioning: ProvisionerCapability.SEMI_AUTO,
      regions: locations.map(({ id, name: place, endpoint }) => ({
        value: id,
        label: `${place} (${id})`,
        endpoint,
      })),
    };
  }
}

function locationOf(storage: ModuleStorage, region: string): StorageLocation {
  const found = storage.locations.find(({ id }) => id === region);
  if (!found) throw new Error(`${storage.name} has no storage in ${region}`);
  return found;
}

function priceOf(
  { price }: ModuleStorage,
  { perGbMonth }: StorageLocation,
): string | undefined {
  return price && perGbMonth
    ? `${Number(perGbMonth)} ${price.currency} per GB a month`
    : undefined;
}
