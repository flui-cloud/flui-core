import { Injectable } from '@nestjs/common';
import { StorageBackendProvider } from '../../../../storage/enums/storage-backend-provider.enum';
import { CloudProvider } from '../../../enums/cloud-provider.enum';
import {
  ConnectObjectStorageKeyDto,
  ObjectStorageKeyStatusDto,
} from '../../../object-storage-keys/object-storage-key.dto';
import {
  ObjectStorageKeyProfile,
  ObjectStorageKeyService,
} from '../../../object-storage-keys/object-storage-key.service';

@Injectable()
export class ScalewayObjectStorageConnectionService extends ObjectStorageKeyService {
  protected readonly profile: ObjectStorageKeyProfile = {
    cloud: CloudProvider.SCALEWAY,
    storage: StorageBackendProvider.SCALEWAY_OBJECT_STORAGE,
    name: 'Scaleway',
    slug: 'scaleway',
    defaultRegion: 'fr-par',
    forcePathStyle: false,
    endpointFor: (region) => `https://s3.${region}.scw.cloud`,
    usesAccountKey: true,
    permissionHint:
      'Give it the ObjectStorageFullAccess permission on the project that holds your backups, and make that project its preferred one. ' +
      'Scaleway can take about five minutes to apply a new permission.',
    labelFor: () => 'Scaleway Object Storage',
  };

  async connect(
    input: ConnectObjectStorageKeyDto,
  ): Promise<ObjectStorageKeyStatusDto> {
    await this.replaceKey(input);
    return this.status(true);
  }
}
