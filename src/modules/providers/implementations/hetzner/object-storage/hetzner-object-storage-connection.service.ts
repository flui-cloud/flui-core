import { Injectable } from '@nestjs/common';
import { StorageBackendProvider } from '../../../../storage/enums/storage-backend-provider.enum';
import { CloudProvider } from '../../../enums/cloud-provider.enum';
import {
  ObjectStorageKeyProfile,
  ObjectStorageKeyService,
} from '../../../object-storage-keys/object-storage-key.service';

@Injectable()
export class HetznerObjectStorageConnectionService extends ObjectStorageKeyService {
  protected readonly profile: ObjectStorageKeyProfile = {
    cloud: CloudProvider.HETZNER,
    storage: StorageBackendProvider.HETZNER_OBJECT_STORAGE,
    name: 'Hetzner',
    slug: 'hetzner',
    defaultRegion: 'nbg1',
    regions: [
      { id: 'nbg1', name: 'Nuremberg' },
      { id: 'fsn1', name: 'Falkenstein' },
      { id: 'hel1', name: 'Helsinki' },
    ],
    forcePathStyle: true,
    endpointFor: (region) => `https://${region}.your-objectstorage.com`,
    usesAccountKey: false,
    permissionHint:
      'Create its credentials in the project that holds your backups.',
    labelFor: (region) => `Hetzner Object Storage (${region})`,
  };
}
