import { GenericS3Backend } from '../../storage/implementations/generic-s3.backend';
import {
  IObjectStorageProvisioner,
  ProvisionInput,
  ProvisionResult,
  ProvisionerCapability,
  ProvisionerReadiness,
} from '../../storage/interfaces/object-storage-provisioner.interface';
import { ObjectStorageKeyService } from './object-storage-key.service';
import { BACKUP_BUCKETS } from './storage-key-form';

/** Makes the buckets with the key a person connected for storage. */
export class KeyedStorageProvisioner implements IObjectStorageProvisioner {
  readonly capability = ProvisionerCapability.SEMI_AUTO;

  constructor(
    private readonly keys: ObjectStorageKeyService,
    private readonly s3: GenericS3Backend,
    private readonly usableForEtcdL1 = false,
  ) {}

  get provider() {
    return this.keys.about.storage;
  }

  async isReady(_userId: string): Promise<ProvisionerReadiness> {
    const key = await this.keys.connected();
    if (key) return { ready: true, region: key.region };
    return { ready: false, ...this.missing() };
  }

  async provisionDestination(input: ProvisionInput): Promise<ProvisionResult> {
    const key = await this.keys.connected();
    if (!key) throw new Error(this.missing().message);
    const { accessKey, secretKey, region, endpoint } = key;
    const { forcePathStyle, bucketPerRegion } = this.keys.about;
    const bucket =
      input.desiredBucketName ??
      defaultBucketName(input.userId, bucketPerRegion ? region : undefined);
    const made = await this.s3.ensureBucket({
      provider: this.provider,
      endpoint,
      region,
      bucket,
      accessKey,
      secretKey,
      forcePathStyle,
    });
    return {
      bucket,
      region,
      endpoint,
      forcePathStyle,
      pathPrefix: `flui/${input.clusterId}`,
      accessKey,
      secretKey,
      usableForEtcdL1: this.usableForEtcdL1,
      alreadyExisted: !made,
    };
  }

  private missing() {
    const { name, slug } = this.keys.about;
    return {
      reason: 'CONNECT_STORAGE_KEY_REQUIRED',
      message: `To keep backups at ${name}, connect a key for its storage in its page under Providers. On the command line: \`flui provider connect ${slug} --for storage\`.`,
    };
  }
}

/** A bucket stays where it was made: one in another place needs another name. */
export function defaultBucketName(userId: string, region?: string): string {
  const short = userId.replaceAll('-', '').slice(0, 12).toLowerCase();
  return [`${BACKUP_BUCKETS}${short}`, ...(region ? [region] : [])].join('-');
}
