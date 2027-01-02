import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThan, Repository } from 'typeorm';
import { ApiTokenEntity } from '../../access/entities/api-token.entity';
import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { ApiTokenRepository } from '../../access/repositories/api-token.repository';
import { KeyStorageService } from '../../access/services/key-storage.service';
import { BackupDestinationEntity } from '../../backups/entities/backup-destination.entity';
import { BackupJobEntity } from '../../backups/entities/backup-job.entity';
import { BackupPolicyDestinationEntity } from '../../backups/entities/backup-policy-destination.entity';
import { BackupEngineClass } from '../../backups/enums/backup-engine-class.enum';
import { BackupJobStatus } from '../../backups/enums/backup-job.enum';
import { DestinationHealthStatus } from '../../backups/enums/destination-health.enum';
import { DestinationRole } from '../../backups/enums/destination-role.enum';
import { CredentialType } from '../../management/entities/credentials.entity';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';
import { GenericS3Backend } from '../../storage/implementations/generic-s3.backend';
import { CloudProvider } from '../enums/cloud-provider.enum';
import {
  ConnectionField,
  ConnectionGuide,
} from '../module-host/contract.generated';
import {
  ConnectObjectStorageKeyDto,
  DatabaseHoldingOldKeyDto,
  DestinationKey,
  ObjectStorageKeyFormDto,
  ObjectStorageKeyStatusDto,
  RefusedDestinationDto,
  StorageKeyDestinationDto,
  UpdateKeyDestinationsResultDto,
} from './object-storage-key.dto';
import {
  StoragePlace,
  StorageKeyRegion,
  keyFields,
  settingsOf,
} from './storage-key-form';
import {
  ACCOUNT_KEY_WARNING,
  KeyPair,
  findKeyPair,
  readKeyPair,
} from './storage-key-pair';
import { StorageKeyTrial } from './storage-key-trial';
import { errorText } from '../../shared/utils/error.util';

export interface ObjectStorageKeyProfile {
  cloud: CloudProvider;
  storage: StorageBackendProvider;
  /** As a person reads it. */
  name: string;
  /** As the commands take it. */
  slug: string;
  defaultRegion: string;
  regions: StorageKeyRegion[];
  forcePathStyle: boolean;
  /** `settings` are the fields asked beside the key, where an address needs one. */
  endpointFor(region: string, settings?: Record<string, string>): string;
  /** Backups use the account key while no storage key is connected. */
  usesAccountKey: boolean;
  permissionHint: string;
  labelFor(region: string): string;
  /** Asked in place of a plain key pair. */
  fields?: ConnectionField[];
  guide?: ConnectionGuide;
  /** How long a key just made can take to be accepted everywhere. */
  settlesInMs?: number;
  /** The place is part of the name of a bucket, so that each place has its own. */
  bucketPerRegion?: boolean;
}

interface KeysInUse {
  storage: KeyPair | null;
  account: KeyPair | null;
}

const STILL_IN_USE_NOTE =
  'Each database keeps the old key beside it until its next successful backup, and a paused one until it is resumed. ';

/** The key a provider's backups use, and the copies of it already handed out. */
@Injectable()
export abstract class ObjectStorageKeyService {
  protected abstract readonly profile: ObjectStorageKeyProfile;
  private readonly logger = new Logger(this.constructor.name);
  /** Trying a key takes a while: only the one sent last is kept. */
  private lastSent = 0;

  get about(): ObjectStorageKeyProfile {
    return this.profile;
  }

  constructor(
    protected readonly tokens: ApiTokenRepository,
    protected readonly keyStorage: KeyStorageService,
    private readonly s3: GenericS3Backend,
    private readonly encryption: EncryptionService,
    @InjectRepository(BackupDestinationEntity)
    private readonly destinations: Repository<BackupDestinationEntity>,
    @InjectRepository(BackupPolicyDestinationEntity)
    private readonly policyDestinations: Repository<BackupPolicyDestinationEntity>,
    @InjectRepository(BackupJobEntity)
    private readonly jobs: Repository<BackupJobEntity>,
  ) {}

  async connect(
    input: ConnectObjectStorageKeyDto,
  ): Promise<ObjectStorageKeyStatusDto> {
    await this.replaceKey(input);
    return this.status(true);
  }

  /** What a person is asked for, and where the storage can be. */
  form(): ObjectStorageKeyFormDto {
    const { cloud, name, regions, defaultRegion, guide, settlesInMs } =
      this.profile;
    return {
      provider: cloud,
      name,
      fields: keyFields(this.profile.fields),
      regions,
      defaultRegion,
      ...(settlesInMs ? { settlesInSeconds: settlesInMs / 1000 } : {}),
      ...(guide ? { guide } : {}),
    };
  }

  /** The key connected for storage and where it was tried out; null without one. */
  async connected(): Promise<(KeyPair & StoragePlace) | null> {
    const token = await findKeyPair(
      this.tokens,
      this.profile.cloud,
      CredentialPurpose.OBJECT_STORAGE,
    );
    if (!token) return null;
    const region =
      token.settings?.region ??
      /\((\w+)\)/.exec(token.label ?? '')?.[1] ??
      this.profile.defaultRegion;
    return {
      ...readKeyPair(this.keyStorage, token),
      region,
      endpoint:
        token.settings?.endpoint ??
        this.profile.endpointFor(region, token.settings),
    };
  }

  /** Tries the key out, then keeps it in place of the one before. */
  private async replaceKey(
    input: ConnectObjectStorageKeyDto,
  ): Promise<ApiTokenEntity> {
    const { cloud, name, permissionHint, defaultRegion } = this.profile;
    const sent = ++this.lastSent;
    const key: KeyPair = {
      accessKey: input.accessKey.trim(),
      secretKey: input.secretKey.trim(),
    };
    const region = input.region ?? defaultRegion;
    if (!this.profile.regions.some(({ id }) => id === region)) {
      throw new BadRequestException(
        `${name} has no storage in ${region}. Choose one of: ${this.profile.regions.map(({ id }) => id).join(', ')}.`,
      );
    }
    const settings = settingsOf(this.profile.fields, input.settings);
    const endpoint = this.profile.endpointFor(region, settings);
    const inUse = await this.keysInUse();
    if (inUse.account?.accessKey === key.accessKey) {
      throw new BadRequestException(
        `This is the key Flui already uses for the whole ${name} account. Create a separate one for storage. ${permissionHint}`,
      );
    }
    await new StorageKeyTrial(this.s3, this.profile).run(key, {
      region,
      endpoint,
    });
    await this.assertUsesBucketsInUse(key, inUse);
    if (sent !== this.lastSent) {
      throw new ConflictException(
        `Another ${name} key was sent after this one, so this one was not kept.`,
      );
    }

    const previous = await this.tokens.findByProviderAndPurpose(
      cloud,
      CredentialPurpose.OBJECT_STORAGE,
    );
    const created = await this.tokens.createToken(
      cloud,
      this.profile.labelFor(region),
      'Used for backups only',
      this.keyStorage.encryptKeyToString(key.secretKey),
      {
        credentialType: CredentialType.ACCESS_KEY_SECRET,
        encryptedAccessKey: this.keyStorage.encryptKeyToString(key.accessKey),
        purpose: CredentialPurpose.OBJECT_STORAGE,
        settings: { ...settings, region, endpoint },
      },
    );
    for (const token of previous ?? []) {
      await this.tokens.deleteToken(token.id).catch((err: unknown) => {
        this.logger.warn(
          `The previous ${name} storage key could not be removed: ${errorText(err)}`,
        );
      });
    }
    return created;
  }

  /** `seesNames` is false for a caller who may not see every destination. */
  async status(seesNames: boolean): Promise<ObjectStorageKeyStatusDto> {
    const inUse = await this.keysInUse();
    const region = (await this.connected())?.region;
    const entities = await this.providerDestinations();
    const destinations = entities.map((d) => this.describe(d, inUse));
    const databases = await this.databasesHoldingOldKey(entities);
    const count = (key: DestinationKey) =>
      destinations.filter((d) => d.key === key).length;
    const counts = {
      storage: count('storage'),
      account: count('account'),
      previous: count('previous'),
      own: count('own'),
      databases: databases.length,
    };
    const warning = this.warningsFor(inUse, counts);
    let source: ObjectStorageKeyStatusDto['source'] = null;
    if (inUse.storage) source = 'storage';
    else if (inUse.account) source = 'account';
    return {
      connected: !!inUse.storage,
      source,
      ...(region ? { region } : {}),
      ...(warning ? { warning } : {}),
      counts,
      ...(seesNames ? { destinations, databases } : {}),
    };
  }

  /**
   * A destination keeps the key it was created with, so a new one reaches none
   * of them until this is asked for.
   */
  async updateDestinations(): Promise<UpdateKeyDestinationsResultDto> {
    const inUse = await this.keysInUse();
    const key = inUse.storage ?? inUse.account;
    const target: DestinationKey = inUse.storage ? 'storage' : 'account';
    if (!key) {
      throw new BadRequestException(
        `No storage key is connected. Connect one with \`flui provider connect ${this.profile.slug} --for storage\`.`,
      );
    }
    const updated: StorageKeyDestinationDto[] = [];
    const refused: RefusedDestinationDto[] = [];
    for (const dest of await this.providerDestinations()) {
      const held = this.describe(dest, inUse);
      if (held.key === target || held.key === 'own') continue;
      const reached = await this.s3.testReadWrite(this.credsOf(dest, key));
      if (!reached.healthy) {
        refused.push({ ...held, reason: reached.error ?? 'Not reachable' });
        continue;
      }
      const metadata: Record<string, any> = {
        ...dest.metadata,
        followsProviderKey: true,
        keyChangedAt: new Date().toISOString(),
      };
      await this.destinations.update(dest.id, {
        accessKeyEncrypted: this.encryption.encrypt(key.accessKey),
        secretKeyEncrypted: this.encryption.encrypt(key.secretKey),
        metadata,
        healthStatus: DestinationHealthStatus.HEALTHY,
        lastHealthCheckAt: new Date(),
      });
      updated.push({ ...held, key: target });
    }
    this.logger.log(
      `${updated.length} ${this.profile.name} destination(s) given the key in use, ${refused.length} left as they were`,
    );
    return {
      updated,
      refused,
      databases: await this.databasesHoldingOldKey(
        await this.providerDestinations(),
      ),
      note: this.stillInUse(),
    };
  }

  private stillInUse(): string {
    return `${STILL_IN_USE_NOTE}Do not revoke the old key at ${this.profile.name} before then.`;
  }

  private warningsFor(
    inUse: KeysInUse,
    counts: ObjectStorageKeyStatusDto['counts'],
  ): string {
    const outdated = inUse.storage
      ? counts.account + counts.previous
      : counts.previous;
    const warnings: string[] = [];
    if (!inUse.storage && inUse.account) warnings.push(ACCOUNT_KEY_WARNING);
    if (outdated > 0 && (inUse.storage || inUse.account)) {
      warnings.push(
        'Some backup destinations still hold a key connected before this one. ' +
          `Give them the key in use with \`flui provider keys ${this.profile.slug} --update-destinations\`.`,
      );
    }
    if (counts.databases > 0) warnings.push(this.stillInUse());
    return warnings.join(' ');
  }

  private async keysInUse(): Promise<KeysInUse> {
    const read = async (purpose: CredentialPurpose) => {
      const token = await findKeyPair(this.tokens, this.profile.cloud, purpose);
      return token ? readKeyPair(this.keyStorage, token) : null;
    };
    return {
      storage: await read(CredentialPurpose.OBJECT_STORAGE),
      account: this.profile.usesAccountKey
        ? await read(CredentialPurpose.COMPUTE)
        : null,
    };
  }

  private providerDestinations(): Promise<BackupDestinationEntity[]> {
    return this.destinations.find({
      where: { provider: this.profile.storage },
      order: { createdAt: 'ASC' },
    });
  }

  private describe(
    dest: BackupDestinationEntity,
    inUse: KeysInUse,
  ): StorageKeyDestinationDto {
    return {
      id: dest.id,
      name: dest.name,
      bucket: dest.bucket,
      key: this.keyOf(dest, inUse),
    };
  }

  private keyOf(
    dest: BackupDestinationEntity,
    { storage, account }: KeysInUse,
  ): DestinationKey {
    const accessKey = this.encryption.decrypt(dest.accessKeyEncrypted);
    if (accessKey === storage?.accessKey) return 'storage';
    if (accessKey === account?.accessKey) return 'account';
    return dest.metadata?.autoProvisioned || dest.metadata?.followsProviderKey
      ? 'previous'
      : 'own';
  }

  private credsOf(dest: BackupDestinationEntity, key: KeyPair) {
    return {
      provider: this.profile.storage,
      endpoint: dest.endpoint,
      region: dest.region,
      bucket: dest.bucket,
      pathPrefix: dest.pathPrefix,
      forcePathStyle: dest.forcePathStyle,
      ...key,
    };
  }

  private async assertUsesBucketsInUse(
    key: KeyPair,
    inUse: KeysInUse,
  ): Promise<void> {
    const closed = new Map<string, string>();
    for (const dest of await this.providerDestinations()) {
      if (this.keyOf(dest, inUse) === 'own') continue;
      const reached = await this.s3.testReadWrite(this.credsOf(dest, key));
      if (reached.healthy) continue;
      const today = await this.s3.testConnection(
        this.credsOf(dest, {
          accessKey: this.encryption.decrypt(dest.accessKeyEncrypted),
          secretKey: this.encryption.decrypt(dest.secretKeyEncrypted),
        }),
      );
      if (today.healthy) closed.set(dest.bucket, reached.error ?? 'refused');
    }
    if (closed.size > 0) {
      const list = [...closed].map(([bucket, why]) => `${bucket} (${why})`);
      throw new BadRequestException(
        `This key cannot use the storage your backups are in: ${list.join(', ')}. ${this.profile.permissionHint}`,
      );
    }
  }

  /**
   * A database gets the destination's key again when a backup of it starts, so
   * one with no successful backup begun since the change still has the old one.
   */
  private async databasesHoldingOldKey(
    destinations: BackupDestinationEntity[],
  ): Promise<DatabaseHoldingOldKeyDto[]> {
    const changedAt = new Map<string, Date>();
    for (const { id, metadata } of destinations) {
      if (metadata?.keyChangedAt) {
        changedAt.set(id, new Date(metadata.keyChangedAt));
      }
    }
    if (changedAt.size === 0) return [];
    const links = await this.policyDestinations.find({
      where: {
        destinationId: In([...changedAt.keys()]),
        role: DestinationRole.PRIMARY,
      },
      relations: ['policy'],
    });
    const holding: DatabaseHoldingOldKeyDto[] = [];
    for (const { policy, destinationId } of links) {
      const since = changedAt.get(destinationId);
      if (!since || policy?.engineClass !== BackupEngineClass.DATABASE) {
        continue;
      }
      if (policy.createdAt > since) continue;
      const succeeded = await this.jobs.count({
        where: {
          policyId: policy.id,
          status: BackupJobStatus.COMPLETED,
          createdAt: MoreThan(since),
        },
      });
      if (succeeded > 0) continue;
      holding.push({
        policyId: policy.id,
        name: policy.name,
        enabled: policy.enabled,
        nextRunAt: policy.nextRunAt,
      });
    }
    return holding;
  }
}
