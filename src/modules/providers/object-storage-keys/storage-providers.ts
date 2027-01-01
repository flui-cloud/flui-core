import { Provider } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ApiTokenRepository } from '../../access/repositories/api-token.repository';
import { KeyStorageService } from '../../access/services/key-storage.service';
import { BackupDestinationEntity } from '../../backups/entities/backup-destination.entity';
import { BackupJobEntity } from '../../backups/entities/backup-job.entity';
import { BackupPolicyDestinationEntity } from '../../backups/entities/backup-policy-destination.entity';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';
import { ObjectStorageProvisionerFactory } from '../../storage/factories/object-storage-provisioner.factory';
import { GenericS3Backend } from '../../storage/implementations/generic-s3.backend';
import {
  GenericS3ObjectStoragePreset,
  MinioObjectStoragePreset,
} from '../../storage/presets/self-hosted-object-storage.presets';
import { ObjectStoragePresetsService } from '../../storage/services/object-storage-presets.service';
import { HetznerObjectStorageConnectionService } from '../implementations/hetzner/object-storage/hetzner-object-storage-connection.service';
import { HetznerObjectStoragePreset } from '../implementations/hetzner/object-storage/hetzner-object-storage.preset';
import { HetznerObjectStorageProvisioner } from '../implementations/hetzner/object-storage/hetzner-object-storage.provisioner';
import { OvhObjectStoragePreset } from '../implementations/ovh/object-storage/ovh-object-storage.preset';
import { OvhObjectStorageProvisioner } from '../implementations/ovh/object-storage/ovh-object-storage.provisioner';
import { ScalewayObjectStorageConnectionService } from '../implementations/scaleway/object-storage/scaleway-object-storage-connection.service';
import { ScalewayObjectStoragePreset } from '../implementations/scaleway/object-storage/scaleway-object-storage.preset';
import { ScalewayObjectStorageProvisioner } from '../implementations/scaleway/object-storage/scaleway-object-storage.provisioner';
import {
  ADDED_PROVIDERS,
  AddedProviders,
} from '../module-host/added-providers';
import {
  ModuleStorageKeys,
  ModuleStoragePreset,
} from '../module-host/module-storage';
import { KeyedStorageProvisioner } from './keyed-storage.provisioner';
import { ObjectStorageKeyService } from './object-storage-key.service';
import { StorageKeyConnections } from './storage-key-connections';

const MODULE_STORAGE_KEYS = 'MODULE_STORAGE_KEYS';

/** The tables a storage key service reads. */
export const STORAGE_KEY_ENTITIES = [
  BackupDestinationEntity,
  BackupPolicyDestinationEntity,
  BackupJobEntity,
];

/** Where backups can go: the storages Flui has code for and the ones of modules. */
export const STORAGE_PROVIDERS: Provider[] = [
  KeyStorageService,
  {
    provide: MODULE_STORAGE_KEYS,
    useFactory: (
      added: AddedProviders,
      ...kept: ConstructorParameters<typeof ObjectStorageKeyService>
    ) => added.storages.map((one) => new ModuleStorageKeys(one, ...kept)),
    inject: [
      ADDED_PROVIDERS,
      ApiTokenRepository,
      KeyStorageService,
      GenericS3Backend,
      EncryptionService,
      ...STORAGE_KEY_ENTITIES.map((entity) => getRepositoryToken(entity)),
    ],
  },
  {
    provide: StorageKeyConnections,
    useFactory: (
      hetzner: ObjectStorageKeyService,
      scaleway: ObjectStorageKeyService,
      ofModules: ObjectStorageKeyService[],
    ) => new StorageKeyConnections([hetzner, scaleway, ...ofModules]),
    inject: [
      HetznerObjectStorageConnectionService,
      ScalewayObjectStorageConnectionService,
      MODULE_STORAGE_KEYS,
    ],
  },
  {
    provide: ObjectStoragePresetsService,
    useFactory: (
      scaleway: ScalewayObjectStoragePreset,
      ovh: OvhObjectStoragePreset,
      hetzner: HetznerObjectStoragePreset,
      minio: MinioObjectStoragePreset,
      generic: GenericS3ObjectStoragePreset,
      added: AddedProviders,
    ) =>
      new ObjectStoragePresetsService([
        scaleway,
        ovh,
        hetzner,
        ...added.storages.map((one) => new ModuleStoragePreset(one)),
        minio,
        generic,
      ]),
    inject: [
      ScalewayObjectStoragePreset,
      OvhObjectStoragePreset,
      HetznerObjectStoragePreset,
      MinioObjectStoragePreset,
      GenericS3ObjectStoragePreset,
      ADDED_PROVIDERS,
    ],
  },
  {
    provide: ObjectStorageProvisionerFactory,
    useFactory: (
      hetzner: HetznerObjectStorageProvisioner,
      scaleway: ScalewayObjectStorageProvisioner,
      ovh: OvhObjectStorageProvisioner,
      ofModules: ObjectStorageKeyService[],
      s3: GenericS3Backend,
    ) =>
      new ObjectStorageProvisionerFactory([
        {
          provider: StorageBackendProvider.HETZNER_OBJECT_STORAGE,
          provisioner: hetzner,
        },
        {
          provider: StorageBackendProvider.SCALEWAY_OBJECT_STORAGE,
          provisioner: scaleway,
        },
        {
          provider: StorageBackendProvider.OVH_OBJECT_STORAGE,
          provisioner: ovh,
        },
        ...ofModules.map((keys) => ({
          provider: keys.about.storage,
          provisioner: new KeyedStorageProvisioner(keys, s3),
        })),
      ]),
    inject: [
      HetznerObjectStorageProvisioner,
      ScalewayObjectStorageProvisioner,
      OvhObjectStorageProvisioner,
      MODULE_STORAGE_KEYS,
      GenericS3Backend,
    ],
  },
];
