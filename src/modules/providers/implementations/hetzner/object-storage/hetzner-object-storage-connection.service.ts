import { Injectable } from '@nestjs/common';
import { CredentialPurpose } from '../../../../access/enums/credential-purpose.enum';
import { StorageBackendProvider } from '../../../../storage/enums/storage-backend-provider.enum';
import { CloudProvider } from '../../../enums/cloud-provider.enum';
import {
  ConnectObjectStorageKeyDto,
  HetznerObjectStorageConnectedDto,
} from '../../../object-storage-keys/object-storage-key.dto';
import {
  ObjectStorageKeyProfile,
  ObjectStorageKeyService,
} from '../../../object-storage-keys/object-storage-key.service';
import {
  KeyPair,
  findKeyPair,
  readKeyPair,
} from '../../../object-storage-keys/storage-key-pair';

const DEFAULT_REGION = 'nbg1';

@Injectable()
export class HetznerObjectStorageConnectionService extends ObjectStorageKeyService {
  protected readonly profile: ObjectStorageKeyProfile = {
    cloud: CloudProvider.HETZNER,
    storage: StorageBackendProvider.HETZNER_OBJECT_STORAGE,
    name: 'Hetzner',
    slug: 'hetzner',
    defaultRegion: DEFAULT_REGION,
    forcePathStyle: true,
    endpointFor: (region) => `https://${region}.your-objectstorage.com`,
    usesAccountKey: false,
    permissionHint:
      'Create its credentials in the project that holds your backups.',
    // loadCreds reads the region back from here.
    labelFor: (region) => `Hetzner Object Storage (${region})`,
  };

  async connect(
    input: ConnectObjectStorageKeyDto,
  ): Promise<HetznerObjectStorageConnectedDto> {
    const created = await this.replaceKey(input);
    return { ready: true, tokenId: created.id, ...(await this.status(true)) };
  }

  async loadCreds(): Promise<(KeyPair & { region: string }) | null> {
    const token = await findKeyPair(
      this.tokens,
      CloudProvider.HETZNER,
      CredentialPurpose.OBJECT_STORAGE,
    );
    if (!token) return null;
    const region = token.label ? /\((\w+)\)/.exec(token.label)?.[1] : undefined;
    return {
      ...readKeyPair(this.keyStorage, token),
      region: region ?? DEFAULT_REGION,
    };
  }
}
