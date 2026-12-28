import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { StorageModule } from '../../../../storage/storage.module';
import { StorageBackendProvider } from '../../../../storage/enums/storage-backend-provider.enum';
import {
  OBJECT_STORAGE_PROVISIONER_REGISTRY,
  ObjectStorageProvisionerRegistration,
  multiProvisionerProvider,
} from '../../../../storage/tokens/object-storage-provisioner-registry.token';
import { ApiTokenEntity } from '../../../../access/entities/api-token.entity';
import { ApiTokenRepository } from '../../../../access/repositories/api-token.repository';
import { KeyStorageService } from '../../../../access/services/key-storage.service';
import { ScalewayProviderModule } from '../scaleway-provider.module';
import { ScalewayObjectStorageProvisioner } from './scaleway-object-storage.provisioner';
import { ScalewayObjectStoragePreset } from './scaleway-object-storage.preset';
import { ScalewayObjectStorageConnectionService } from './scaleway-object-storage-connection.service';
import { ScalewayObjectStorageConnectionController } from './scaleway-object-storage-connection.controller';
import { EncryptionModule } from '../../../../shared/encryption/encryption.module';
import { BackupDestinationEntity } from '../../../../backups/entities/backup-destination.entity';
import { BackupJobEntity } from '../../../../backups/entities/backup-job.entity';
import { IamModule } from '../../../../iam/iam.module';
import { BackupPolicyDestinationEntity } from '../../../../backups/entities/backup-policy-destination.entity';

/**
 * API-only module che aggiunge il provisioning automatico di Scaleway Object
 * Storage. Usa la chiave collegata per lo storage o, se manca, quella
 * dell'account — quindi richiede ApiTokenRepository (TypeORM DataSource).
 *
 * Importa questo modulo in ProvidersModule (API), NON in CliProvidersModule.
 */
@Module({
  imports: [
    StorageModule,
    ScalewayProviderModule,
    EncryptionModule,
    IamModule,
    TypeOrmModule.forFeature([
      ApiTokenEntity,
      BackupDestinationEntity,
      BackupPolicyDestinationEntity,
      BackupJobEntity,
    ]),
  ],
  controllers: [ScalewayObjectStorageConnectionController],
  providers: [
    ApiTokenRepository,
    KeyStorageService,
    ScalewayObjectStorageConnectionService,
    ScalewayObjectStorageProvisioner,
    ScalewayObjectStoragePreset,

    multiProvisionerProvider({
      provide: OBJECT_STORAGE_PROVISIONER_REGISTRY,
      useFactory: (
        p: ScalewayObjectStorageProvisioner,
      ): ObjectStorageProvisionerRegistration => ({
        provider: StorageBackendProvider.SCALEWAY_OBJECT_STORAGE,
        provisioner: p,
      }),
      inject: [ScalewayObjectStorageProvisioner],
      multi: true,
    }),
  ],
  exports: [
    ScalewayObjectStorageProvisioner,
    ScalewayObjectStoragePreset,
    OBJECT_STORAGE_PROVISIONER_REGISTRY,
  ],
})
export class ScalewayObjectStorageModule {}
