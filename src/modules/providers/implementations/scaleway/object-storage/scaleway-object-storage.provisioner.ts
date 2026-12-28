import { Injectable, Logger } from '@nestjs/common';
import {
  IObjectStorageProvisioner,
  ProvisionerCapability,
  ProvisionerReadiness,
  ProvisionInput,
  ProvisionResult,
} from '../../../../storage/interfaces/object-storage-provisioner.interface';
import { StorageBackendProvider } from '../../../../storage/enums/storage-backend-provider.enum';
import { ApiTokenRepository } from '../../../../access/repositories/api-token.repository';
import { KeyStorageService } from '../../../../access/services/key-storage.service';
import { GenericS3Backend } from '../../../../storage/implementations/generic-s3.backend';
import {
  ACCOUNT_KEY_WARNING,
  KeyPair,
  findScalewayStorageKey,
  readKeyPair,
} from '../../../object-storage-keys/storage-key-pair';

const SCALEWAY_DEFAULT_REGION = 'fr-par';

function endpointFor(region: string): string {
  return `https://s3.${region}.scw.cloud`;
}

/**
 * Creates the bucket and hands out the key kept beside what it protects: the
 * one connected for storage, or the account key where none was connected.
 * Scaleway grants storage per project, never per bucket.
 */
@Injectable()
export class ScalewayObjectStorageProvisioner
  implements IObjectStorageProvisioner
{
  private readonly logger = new Logger(ScalewayObjectStorageProvisioner.name);
  readonly provider = StorageBackendProvider.SCALEWAY_OBJECT_STORAGE;
  readonly capability = ProvisionerCapability.FULL_AUTO;

  constructor(
    private readonly apiTokenRepo: ApiTokenRepository,
    private readonly keyStorage: KeyStorageService,
    private readonly genericS3: GenericS3Backend,
  ) {}

  async isReady(_userId: string): Promise<ProvisionerReadiness> {
    const key = await findScalewayStorageKey(this.apiTokenRepo);
    if (!key) {
      return {
        ready: false,
        reason: 'CONNECT_SCALEWAY_REQUIRED',
        message:
          'Scaleway is not connected. Add its key in the provider settings.',
      };
    }
    return key.source === 'account'
      ? { ready: true, warning: ACCOUNT_KEY_WARNING }
      : { ready: true };
  }

  async provisionDestination(input: ProvisionInput): Promise<ProvisionResult> {
    const region = input.desiredRegion ?? SCALEWAY_DEFAULT_REGION;
    const endpoint = endpointFor(region);
    const bucket =
      input.desiredBucketName ?? this.defaultBucketName(input.userId);
    const { accessKey, secretKey } = await this.loadScalewayCreds();
    const alreadyExisted = await this.bucketExists(
      endpoint,
      region,
      bucket,
      accessKey,
      secretKey,
    );
    if (!alreadyExisted) {
      await this.genericS3.ensureBucket({
        provider: this.provider,
        endpoint,
        region,
        bucket,
        accessKey,
        secretKey,
        forcePathStyle: false,
      });
    }
    return {
      bucket,
      region,
      endpoint,
      forcePathStyle: false,
      pathPrefix: `flui/${input.clusterId}`,
      accessKey,
      secretKey,
      // Costi calcolati dal BillingEstimatorService (per-provider table) in cents-per-TB.
      usableForEtcdL1: true,
      alreadyExisted,
    };
  }

  private defaultBucketName(userId: string): string {
    const short = userId.replaceAll('-', '').slice(0, 12).toLowerCase();
    return `flui-backups-${short}`;
  }

  private async loadScalewayCreds(): Promise<KeyPair> {
    const key = await findScalewayStorageKey(this.apiTokenRepo);
    if (!key) throw new Error('Scaleway access key not found');
    if (key.source === 'account') this.logger.warn(ACCOUNT_KEY_WARNING);
    return readKeyPair(this.keyStorage, key.token);
  }

  private async bucketExists(
    endpoint: string,
    region: string,
    bucket: string,
    accessKey: string,
    secretKey: string,
  ): Promise<boolean> {
    const result = await this.genericS3.testConnection({
      provider: this.provider,
      endpoint,
      region,
      bucket,
      accessKey,
      secretKey,
      forcePathStyle: false,
    });
    return result.healthy;
  }
}
