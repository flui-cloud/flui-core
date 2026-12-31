import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { BackupDestinationEntity } from '../../backups/entities/backup-destination.entity';
import { ObjectStorageProvisionerFactory } from '../../storage/factories/object-storage-provisioner.factory';
import { IObjectStorageProvisioner } from '../../storage/interfaces/object-storage-provisioner.interface';
import { providerName } from '../../infrastructure/clusters/utils/provider-name';
import { STORAGE_OF_PROVIDER } from '../../backups/utils/platform-readiness.util';
import { BackupDestination, ResolvedDestination } from './volume-backups.types';

const CHOOSE_DESTINATION =
  'Choose a backup destination (flui backup destination list shows the ones you have).';

@Injectable()
export class VolumeBackupDestinationService {
  constructor(
    @InjectRepository(BackupDestinationEntity)
    private readonly destinationRepository: Repository<BackupDestinationEntity>,
    private readonly encryptionService: EncryptionService,
    private readonly objectStorageProvisionerFactory: ObjectStorageProvisionerFactory,
  ) {}

  /**
   * If the caller passed an explicit destination, use it. Otherwise auto-
   * provision on the cluster provider's storage, which requires its storage
   * credentials to be connected.
   */
  async resolve(
    explicit: BackupDestination | undefined,
    destinationId: string | undefined,
    cloudProvider: CloudProvider,
    clusterId: string,
    userId: string | undefined,
  ): Promise<ResolvedDestination> {
    if (explicit) return explicit;

    // A registered destination is the good path: its credentials are already
    // encrypted at rest, and the copy ends up linked to it in the ledger
    // instead of pointing at a bucket nothing else knows about.
    if (destinationId) {
      const dest = await this.destinationRepository.findOne({
        where: { id: destinationId },
      });
      if (!dest) {
        throw new NotFoundException(
          `Backup destination ${destinationId} not found`,
        );
      }
      return {
        bucket: dest.bucket,
        endpoint: dest.endpoint,
        region: dest.region,
        accessKeyId: this.encryptionService.decrypt(dest.accessKeyEncrypted),
        secretAccessKey: this.encryptionService.decrypt(
          dest.secretKeyEncrypted,
        ),
        keyPrefix: dest.pathPrefix,
        registered: dest,
      };
    }

    const provisioner = await this.provisionerFor(cloudProvider, userId);
    const result = await provisioner.provisionDestination({
      userId,
      clusterId,
    });
    return {
      bucket: result.bucket,
      endpoint: result.endpoint,
      region: result.region,
      accessKeyId: result.accessKey,
      secretAccessKey: result.secretKey,
      keyPrefix: result.pathPrefix,
    };
  }

  /**
   * Only the cluster provider's own storage is created unasked: storage
   * elsewhere is billed by another account, so a person has to choose it.
   */
  private async provisionerFor(
    cloudProvider: CloudProvider,
    userId: string | undefined,
  ): Promise<IObjectStorageProvisioner> {
    const own = STORAGE_OF_PROVIDER[cloudProvider];
    const name = providerName(cloudProvider);
    if (!own) {
      throw new BadRequestException(
        `Flui does not create backup storage for a cluster on ${name} by itself. ${CHOOSE_DESTINATION}`,
      );
    }
    const provisioner = this.objectStorageProvisionerFactory.forProvider(own);
    if (!provisioner) {
      throw new BadRequestException(
        `This installation cannot create backup storage on ${name}. ${CHOOSE_DESTINATION}`,
      );
    }
    if (!userId) {
      throw new BadRequestException(
        'userId is required to auto-provision a backup destination',
      );
    }
    const readiness = await provisioner.isReady(userId);
    if (!readiness.ready) {
      throw new BadRequestException(
        readiness.message ??
          `Object-storage provisioner not ready (${readiness.reason ?? 'unknown'})`,
      );
    }
    return provisioner;
  }
}
