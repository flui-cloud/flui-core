import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import { BackupArtifactLocationEntity } from '../entities/backup-artifact-location.entity';
import { BackupPolicyDestinationEntity } from '../entities/backup-policy-destination.entity';
import { BackupClusterProtectionEntity } from '../entities/backup-cluster-protection.entity';
import { RestoreJobEntity } from '../entities/restore-job.entity';
import { RestoreJobStatus } from '../enums/restore-job.enum';
import { DestinationRole } from '../enums/destination-role.enum';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { StorageBackendFactory } from '../../storage/factories/storage-backend.factory';
import {
  IBackupStorageBackend,
  StorageBackendCredentials,
} from '../../storage/interfaces/backup-storage-backend.interface';
import { BackupDestinationsService } from './backup-destinations.service';
import { BackupPoliciesService } from './backup-policies.service';
import { trimSlashes } from '../utils/destination-layout.util';
import { describeError } from '../../shared/utils/error.util';
import {
  BucketKeptReason,
  DestinationReleasePlan,
  DestinationReleaseResult,
  bucketCreatedByFlui,
  bucketKeptBecause,
  isMissingBucket,
  isUnderPrefix,
  provisionedByFlui,
  releaseRefusal,
} from '../utils/destination-release.util';

const RESTORING: RestoreJobStatus[] = [
  RestoreJobStatus.PENDING,
  RestoreJobStatus.PREVIEWING,
  RestoreJobStatus.RESTORING,
];

/**
 * Deletes a destination Flui provisioned together with its data: the objects
 * under its own folder, then the bucket when Flui created it and nothing else
 * is left in it, then the record. The bucket is shared per account, so a
 * folder another installation writes to keeps it alive.
 */
@Injectable()
export class DestinationReleaseService {
  private readonly logger = new Logger(DestinationReleaseService.name);

  constructor(
    @InjectRepository(BackupDestinationEntity)
    private readonly destinationRepo: Repository<BackupDestinationEntity>,
    @InjectRepository(BackupArtifactLocationEntity)
    private readonly locationRepo: Repository<BackupArtifactLocationEntity>,
    @InjectRepository(BackupArtifactEntity)
    private readonly artifactRepo: Repository<BackupArtifactEntity>,
    @InjectRepository(BackupPolicyDestinationEntity)
    private readonly policyLinks: Repository<BackupPolicyDestinationEntity>,
    @InjectRepository(BackupClusterProtectionEntity)
    private readonly protections: Repository<BackupClusterProtectionEntity>,
    @InjectRepository(RestoreJobEntity)
    private readonly restoreRepo: Repository<RestoreJobEntity>,
    private readonly destinations: BackupDestinationsService,
    private readonly storage: StorageBackendFactory,
    private readonly policies: BackupPoliciesService,
  ) {}

  async all(): Promise<BackupDestinationEntity[]> {
    return this.destinationRepo.find({ order: { createdAt: 'ASC' } });
  }

  async plan(
    id: string,
    leaving: ReadonlySet<string> = new Set(),
  ): Promise<DestinationReleasePlan> {
    return this.planFor(await this.find(id), leaving);
  }

  async planFor(
    dest: BackupDestinationEntity,
    leaving: ReadonlySet<string> = new Set(),
  ): Promise<DestinationReleasePlan> {
    const refusal = releaseRefusal(dest);
    const createdByFlui = bucketCreatedByFlui(dest);
    const [backups, platformBackups, policies, shared] = await Promise.all([
      this.locationRepo.count({ where: { destinationId: dest.id } }),
      this.locationRepo.count({
        where: {
          destinationId: dest.id,
          artifact: { engineClass: BackupEngineClass.PLATFORM },
        },
        relations: { artifact: true },
      }),
      this.policyLinks.count({ where: { destinationId: dest.id } }),
      this.sharedWithAnotherDestination(dest, leaving),
    ]);

    let objects: number | null = null;
    let bytes: number | null = null;
    let holdsOtherData: boolean | null = null;
    let error: string | null = null;
    if (!refusal) {
      try {
        const { backend, creds } = this.storageOf(dest);
        const usage = await backend.getUsage(creds);
        objects = usage.objectCount;
        bytes = usage.bytes;
        holdsOtherData = await this.holdsOtherData(backend, creds);
      } catch (err) {
        error = describeError(err);
      }
    }
    let keptBecause: BucketKeptReason | null;
    if (refusal) {
      keptBecause = createdByFlui ? null : 'not_created_by_flui';
    } else {
      keptBecause = bucketKeptBecause({
        createdByFlui,
        sharedWithAnotherDestination: shared,
        holdsOtherData,
      });
    }

    return {
      destinationId: dest.id,
      name: dest.name,
      provider: dest.provider,
      bucket: dest.bucket,
      pathPrefix: dest.pathPrefix ?? null,
      provisionedByFlui: provisionedByFlui(dest),
      refusal,
      backups,
      platformBackups,
      policies,
      objects,
      bytes,
      bucketCreatedByFlui: createdByFlui,
      bucketGoes: !refusal && keptBecause === null,
      bucketKeptBecause: keptBecause,
      error,
    };
  }

  async release(
    id: string,
    leaving: ReadonlySet<string> = new Set(),
  ): Promise<DestinationReleaseResult> {
    return this.releaseFor(await this.find(id), leaving);
  }

  async releaseFor(
    dest: BackupDestinationEntity,
    leaving: ReadonlySet<string> = new Set(),
  ): Promise<DestinationReleaseResult> {
    const refusal = releaseRefusal(dest);
    if (refusal) throw new BadRequestException(refusal);
    const restoring = await this.restoreRepo.count({
      where: { sourceDestinationId: dest.id, status: In(RESTORING) },
    });
    if (restoring > 0) {
      throw new ConflictException(
        `A restore is reading from the destination ${dest.name}. Wait for it to finish before deleting its backups.`,
      );
    }

    const { backend, creds } = this.storageOf(dest);
    const root = trimSlashes(dest.pathPrefix);
    // Proves the storage answers before anything that would stop backups. A
    // bucket already deleted answers too: it holds nothing left to delete.
    const bucketAlreadyGone = await backend.listObjects(creds, '').then(
      () => false,
      (err) => {
        if (isMissingBucket(err)) return true;
        throw err;
      },
    );

    const policiesRemoved = await this.detachPolicies(dest.id);
    const protectionsStopped = await this.stopProtections(dest.id);
    if (bucketAlreadyGone) {
      const backupsForgotten = await this.forgetBackups(dest.id);
      await this.destinationRepo.delete(dest.id);
      this.logger.log(
        `[destination-release] ${dest.name}: bucket ${dest.bucket} was already gone, ${policiesRemoved} polic(ies) removed`,
      );
      return {
        destinationId: dest.id,
        name: dest.name,
        bucket: dest.bucket,
        pathPrefix: dest.pathPrefix ?? null,
        objectsDeleted: 0,
        bucketDeleted: false,
        bucketKeptBecause: null,
        bucketAlreadyGone: true,
        policiesRemoved,
        protectionsStopped,
        backupsForgotten,
        destinationRemoved: true,
        error: null,
      };
    }
    const objectsDeleted = await this.deleteUnderPrefix(backend, creds, root);
    await backend.abortUploadsUnder?.(creds, `${root}/`);
    const backupsForgotten = await this.forgetBackups(dest.id);

    let keptBecause: BucketKeptReason | null = bucketKeptBecause({
      createdByFlui: bucketCreatedByFlui(dest),
      sharedWithAnotherDestination: await this.sharedWithAnotherDestination(
        dest,
        leaving,
      ),
      holdsOtherData: false,
    });
    let bucketDeleted = false;
    if (keptBecause === null) {
      try {
        bucketDeleted =
          (await backend.deleteBucketIfEmpty?.({
            ...creds,
            pathPrefix: undefined,
          })) ?? false;
        if (!bucketDeleted) keptBecause = 'holds_other_data';
      } catch (err) {
        keptBecause = 'delete_failed';
        this.logger.warn(
          `[destination-release] could not delete the bucket ${dest.bucket}: ${describeError(err)}`,
        );
      }
    }

    await this.destinationRepo.delete(dest.id);
    const bucketFate = bucketDeleted ? 'deleted' : `kept (${keptBecause})`;
    this.logger.log(
      `[destination-release] ${dest.name}: ${objectsDeleted} object(s) under ${root} deleted, bucket ${dest.bucket} ${bucketFate}, ${policiesRemoved} polic(ies) removed`,
    );
    return {
      destinationId: dest.id,
      name: dest.name,
      bucket: dest.bucket,
      pathPrefix: dest.pathPrefix ?? null,
      objectsDeleted,
      bucketDeleted,
      bucketKeptBecause: bucketDeleted ? null : keptBecause,
      policiesRemoved,
      protectionsStopped,
      backupsForgotten,
      destinationRemoved: true,
      error: null,
    };
  }

  private async find(id: string): Promise<BackupDestinationEntity> {
    const dest = await this.destinationRepo.findOne({ where: { id } });
    if (!dest) throw new NotFoundException(`BackupDestination ${id} not found`);
    return dest;
  }

  private storageOf(dest: BackupDestinationEntity): {
    backend: IBackupStorageBackend;
    creds: StorageBackendCredentials;
  } {
    return {
      backend: this.storage.forProvider(dest.provider),
      creds: this.destinations.toCredentials(dest),
    };
  }

  private async sharedWithAnotherDestination(
    dest: BackupDestinationEntity,
    leaving: ReadonlySet<string>,
  ): Promise<boolean> {
    const sameBucket = await this.destinationRepo.find({
      where: {
        provider: dest.provider,
        endpoint: dest.endpoint,
        bucket: dest.bucket,
      },
      select: { id: true },
    });
    return sameBucket.some((d) => d.id !== dest.id && !leaving.has(d.id));
  }

  private async holdsOtherData(
    backend: IBackupStorageBackend,
    creds: StorageBackendCredentials,
  ): Promise<boolean> {
    const root = trimSlashes(creds.pathPrefix);
    const whole = { ...creds, pathPrefix: undefined };
    let token: string | undefined;
    do {
      const page = await backend.listObjects(whole, '', token);
      if (page.keys.some((k) => !isUnderPrefix(k, root))) return true;
      token = page.hasMore ? page.continuationToken : undefined;
    } while (token);
    return false;
  }

  /**
   * A policy that writes here first loses its reason to exist: it is removed,
   * which also stops a database shipping its log here. One that only copies
   * here keeps running against its other destinations.
   */
  private async detachPolicies(destinationId: string): Promise<number> {
    const links = await this.policyLinks.find({ where: { destinationId } });
    let removed = 0;
    for (const policyId of new Set(links.map((l) => l.policyId))) {
      const primary = links.some(
        (l) => l.policyId === policyId && l.role === DestinationRole.PRIMARY,
      );
      const elsewhere = await this.policyLinks.count({
        where: { policyId, destinationId: Not(destinationId) },
      });
      if (primary || elsewhere === 0) {
        await this.policies.delete(policyId);
        removed += 1;
      } else {
        await this.policyLinks.delete({ policyId, destinationId });
      }
    }
    return removed;
  }

  private async stopProtections(destinationId: string): Promise<number> {
    const stopped = await this.protections.delete({ destinationId });
    await this.protections.update(
      { replicaDestinationId: destinationId },
      { replicaDestinationId: null },
    );
    return stopped.affected ?? 0;
  }

  private async deleteUnderPrefix(
    backend: IBackupStorageBackend,
    creds: StorageBackendCredentials,
    root: string,
  ): Promise<number> {
    let deleted = 0;
    let token: string | undefined;
    do {
      const page = await backend.listObjects(creds, '', token);
      const keys = page.keys.filter((k) => isUnderPrefix(k, root));
      if (keys.length > 0) {
        await backend.deleteObjects(creds, keys);
        deleted += keys.length;
      }
      token = page.hasMore ? page.continuationToken : undefined;
    } while (token);
    return deleted;
  }

  /** Copies kept elsewhere stay; a backup whose only copy was here goes with it. */
  private async forgetBackups(destinationId: string): Promise<number> {
    const here = await this.locationRepo.find({
      where: { destinationId },
      select: { id: true, artifactId: true },
    });
    if (here.length === 0) return 0;
    await this.locationRepo.delete({ destinationId });
    const artifactIds = [...new Set(here.map((l) => l.artifactId))];
    const elsewhere = await this.locationRepo.find({
      where: { artifactId: In(artifactIds) },
      select: { artifactId: true },
    });
    const kept = new Set(elsewhere.map((l) => l.artifactId));
    const gone = artifactIds.filter((id) => !kept.has(id));
    if (gone.length > 0) await this.artifactRepo.delete({ id: In(gone) });
    return here.length;
  }
}
