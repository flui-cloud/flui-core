import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThanOrEqual, Not, Repository } from 'typeorm';
import type { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';
import { StorageBackendFactory } from '../../storage/factories/storage-backend.factory';
import { BackupArtifactLocationEntity } from '../entities/backup-artifact-location.entity';
import { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { BackupJobEntity } from '../entities/backup-job.entity';
import { RestoreJobEntity } from '../entities/restore-job.entity';
import { ArtifactLocationState } from '../enums/artifact-location-state.enum';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import {
  BackupJobStatus,
  BackupJobTriggerType,
} from '../enums/backup-job.enum';
import { DestinationRole } from '../enums/destination-role.enum';
import { RestoreJobStatus } from '../enums/restore-job.enum';
import { RCLONE_CRYPT_CIPHER } from '../utils/rclone-crypt.util';
import { trimSlashes } from '../utils/destination-layout.util';
import {
  LAST_BACKUP_KIND,
  LastBackupOrigin,
  ONLY_LAST_BACKUPS,
  isLastBackup,
  isUnfinishedLastBackup,
  lastBackupEnd,
} from '../utils/last-backup.util';
import type { BackupSource } from '../utils/restore-entry.util';
import { BackupDestinationsService } from './backup-destinations.service';
import type { DumpContents } from './logical-dump-postgres.util';
import { ContinuousBackupEngineRegistry } from './continuous-backup-engine.registry';

export interface LastBackup {
  /** Of the backup, and of its run: chosen by whoever asks, so that asking again is the same one. */
  id: string;
  jobId: string;
  userId: string;
  clusterId: string;
  applicationId: string;
  destinationId: string;
  engine: 'postgres-dump' | 'mariadb-dump';
  engineRef: string;
  identities: { user: string; database: string };
  source: BackupSource;
  origin: LastBackupOrigin;
}

type Dump = Pick<LastBackup, 'engineRef' | 'applicationId'> & {
  engine?: string;
};

const OVER = [
  RestoreJobStatus.COMPLETED,
  RestoreJobStatus.FAILED,
  RestoreJobStatus.CANCELLED,
];
const A_PASS = 100;
const NOT_STORED = Not(ArtifactLocationState.AVAILABLE);
const IS_STORED = 'This last backup is in its storage already';

export const LAST_BACKUP_ONLY =
  'Only the last backup of a temporary instance can be deleted alone. Any other may be what later ones of the same database are built on: change how long they are kept, or delete the destination with all it holds.';

/**
 * The records of the backups made right before a temporary instance is removed.
 * One is written down before anything is stored and never forgotten while its
 * file may still be there.
 */
@Injectable()
export class LastBackupsService {
  private readonly logger = new Logger(LastBackupsService.name);

  constructor(
    @InjectRepository(BackupArtifactEntity)
    private readonly artifacts: Repository<BackupArtifactEntity>,
    @InjectRepository(BackupArtifactLocationEntity)
    private readonly locations: Repository<BackupArtifactLocationEntity>,
    @InjectRepository(BackupJobEntity)
    private readonly jobs: Repository<BackupJobEntity>,
    @InjectRepository(RestoreJobEntity)
    private readonly restores: Repository<RestoreJobEntity>,
    @InjectRepository(BackupDestinationEntity)
    private readonly places: Repository<BackupDestinationEntity>,
    private readonly destinations: BackupDestinationsService,
    private readonly storage: StorageBackendFactory,
    private readonly engines: ContinuousBackupEngineRegistry,
  ) {}

  /** Before anything is stored, and again before each try. Throws for one that is stored: it is never written over. */
  async open(backup: LastBackup): Promise<void> {
    const { id, jobId, applicationId, clusterId, destinationId } = backup;
    if (await this.storedOf(id)) throw new Error(IS_STORED);
    const engine = this.engines.forEngine(backup.engine);
    const objectKeyPrefix = engine.artifactObjectPrefix(applicationId);
    const running = {
      status: BackupJobStatus.RUNNING,
      errorMessage: null,
      finishedAt: null,
    };
    const { affected } = await this.jobs.update({ id: jobId }, running);
    if (!affected) {
      await this.jobs.insert({
        id: jobId,
        clusterId,
        applicationId,
        userId: backup.userId,
        triggerType: BackupJobTriggerType.ON_DEMAND,
        triggerContext: { lastBackupOf: backup.origin.instanceId } as never,
        scopeSnapshot: { applicationIds: [applicationId] },
        startedAt: new Date(),
        metadata: { engineRef: backup.engineRef } as never,
        ...running,
      });
    }
    const expiresAt = lastBackupEnd(new Date());
    const known = await this.artifacts.update({ id }, { expiresAt });
    if (!known.affected) {
      await this.artifacts.insert({
        id,
        backupJobId: jobId,
        clusterId,
        applicationId,
        engineClass: BackupEngineClass.DATABASE,
        engine: backup.engine,
        engineRef: backup.engineRef,
        expiresAt,
        manifestSummary: {
          kind: LAST_BACKUP_KIND,
          lastBackup: { ...backup.origin },
          applicationId,
          identities: backup.identities,
          source: { ...backup.source },
          catalogSlug: engine.catalogSlug,
          repository: { objectKeyPrefix, cipher: RCLONE_CRYPT_CIPHER },
        } as never,
        metadata: {},
      });
    }
    const at = { artifactId: id, destinationId };
    const kept = await this.locations.update(
      { ...at, state: NOT_STORED },
      { state: ArtifactLocationState.PENDING, lastError: null },
    );
    if (!kept.affected) {
      if (await this.storedOf(id)) throw new Error(IS_STORED);
      await this.locations.insert({
        ...at,
        role: DestinationRole.PRIMARY,
        state: ArtifactLocationState.PENDING,
        objectKeyPrefix,
      });
    }
  }

  /** What the job that stores it needs, and nothing else may read. */
  async writer({
    engine,
    engineRef,
    applicationId,
    destinationId,
  }: LastBackup): Promise<Record<string, string>> {
    const destination = await this.placeOf(destinationId);
    return this.engines.forEngine(engine).dumpWriter({
      sourceAppId: applicationId,
      engineRef,
      destination,
    });
  }

  /** Asked of the storage itself: what a job said of it is not enough to remove the only other copy. */
  async isStored(backup: LastBackup): Promise<boolean> {
    const destination = await this.placeOf(backup.destinationId);
    const [encrypted] = this.keysOf(backup, destination);
    return (await this.listed(backup, destination)).includes(encrypted);
  }

  /** What was closed, for whoever could not write down that it was. Null for one that was not. */
  async storedOf(
    id: string,
  ): Promise<{ bytes: number; contents?: DumpContents } | null> {
    const location = await this.locations.findOne({
      where: { artifactId: id, state: ArtifactLocationState.AVAILABLE },
    });
    if (!location) return null;
    const artifact = await this.artifacts.findOne({ where: { id } });
    const contents = artifact?.manifestSummary?.contents as
      | DumpContents
      | undefined;
    return {
      bytes: Number(location.bytesStored ?? 0),
      ...(contents ? { contents } : {}),
    };
  }

  /** From here on it can be found, restored and deleted. */
  async close(
    backup: LastBackup,
    bytes: number,
    contents?: DumpContents,
  ): Promise<void> {
    const now = new Date();
    const known = await this.artifacts.findOne({ where: { id: backup.id } });
    await this.artifacts.update(
      { id: backup.id },
      {
        sizeBytes: String(bytes),
        expiresAt: lastBackupEnd(now),
        manifestSummary: { ...known?.manifestSummary, contents } as never,
      },
    );
    await this.jobs.update(
      { id: backup.jobId },
      {
        status: BackupJobStatus.COMPLETED,
        finishedAt: now,
        errorMessage: null,
      },
    );
    await this.locations.update(
      { artifactId: backup.id, destinationId: backup.destinationId },
      {
        state: ArtifactLocationState.AVAILABLE,
        bytesStored: String(bytes),
        verifiedAt: now,
        lastError: null,
      },
    );
  }

  /** A try that came to nothing. What it may have left is written over by the next one, or goes at its end. One that is stored stays so. */
  async fail(backup: LastBackup, reason: string): Promise<void> {
    await this.locations.update(
      {
        artifactId: backup.id,
        destinationId: backup.destinationId,
        state: NOT_STORED,
      },
      { state: ArtifactLocationState.FAILED, lastError: reason },
    );
    if (await this.storedOf(backup.id)) return;
    await this.jobs.update(
      { id: backup.jobId },
      {
        status: BackupJobStatus.FAILED,
        finishedAt: new Date(),
        errorMessage: reason,
      },
    );
  }

  /**
   * Nobody wants it any more. The record goes only once the storage says that
   * nothing of it is there. One that was closed stays, unless told otherwise.
   */
  async drop(
    { id, jobId }: Pick<LastBackup, 'id' | 'jobId'>,
    { evenIfStored = false } = {},
  ): Promise<void> {
    const state = ArtifactLocationState.AVAILABLE;
    if (
      !evenIfStored &&
      (await this.locations.findOne({ where: { artifactId: id, state } }))
    ) {
      return;
    }
    await this.locations.update(
      { artifactId: id },
      { state: ArtifactLocationState.FAILED },
    );
    await this.artifacts.update({ id }, { expiresAt: new Date() });
    await this.jobs.delete({ id: jobId });
  }

  /** Those past their end, whose turn it is: one whose storage does not answer lets the others go first. */
  over(now: Date): Promise<BackupArtifactEntity[]> {
    return this.artifacts.find({
      where: {
        manifestSummary: ONLY_LAST_BACKUPS,
        expiresAt: LessThanOrEqual(now),
      },
      order: { updatedAt: 'ASC' },
      take: A_PASS,
    });
  }

  /** The file, then the record. Throws, with both still known, when the storage does not answer. */
  async erase(artifact: BackupArtifactEntity): Promise<void> {
    if (!isLastBackup(artifact)) throw new Error(LAST_BACKUP_ONLY);
    const { id: artifactId, engine, engineRef, applicationId } = artifact;
    const stored = await this.locations.find({ where: { artifactId } });
    for (const { destinationId } of stored) {
      const destination = await this.placeOf(destinationId);
      const of = { engine, engineRef, applicationId };
      const keys = this.keysOf(of, destination);
      await this.storage
        .forProvider(destination.provider as StorageBackendProvider)
        .deleteObjects(this.destinations.toCredentials(destination), keys);
      // A storage that refuses to delete one answers all the same.
      const left = await this.listed(of, destination);
      if (keys.some((key) => left.includes(key))) {
        throw new Error('the storage kept the file');
      }
    }
    await this.locations.delete({ artifactId });
    await this.artifacts.delete({ id: artifactId });
  }

  /** For a person, who confirmed it. `deleted` is false when the storage did not answer: Flui goes on trying. */
  async remove(
    id: string,
  ): Promise<{ deleted: boolean; reason: string | null }> {
    const artifact = await this.artifacts.findOne({
      where: { id },
      relations: { locations: true },
    });
    if (!artifact) throw new NotFoundException(`Backup ${id} not found`);
    if (!isLastBackup(artifact))
      throw new BadRequestException(LAST_BACKUP_ONLY);
    if (isUnfinishedLastBackup(artifact)) {
      throw new ConflictException(
        'This backup is still being made, before its temporary instance is removed. Remove the instance without it instead.',
      );
    }
    const { metadata, expiresAt } = artifact;
    // Nobody starts a restore from it any more; one that began before goes on.
    await this.artifacts.update(
      { id },
      {
        metadata: {
          ...metadata,
          deletionAskedAt: new Date().toISOString(),
        } as never,
      },
    );
    if (await this.isBeingRestored(id)) {
      await this.artifacts.update(
        { id },
        { metadata: metadata as never, expiresAt },
      );
      throw new ConflictException(
        'A restore is reading this backup. Delete it once the restore is over.',
      );
    }
    await this.artifacts.update({ id }, { expiresAt: new Date() });
    try {
      await this.erase(artifact);
      return { deleted: true, reason: null };
    } catch (error) {
      this.logger.warn(
        `Last backup ${id} not deleted yet: ${(error as Error).message}`,
      );
      return {
        deleted: false,
        reason:
          'Its storage did not answer, so the backup may still be there. It cannot be restored any more, stays listed, and Flui tries to delete it again every hour.',
      };
    }
  }

  async isBeingRestored(artifactId: string): Promise<boolean> {
    return (
      (await this.restores.count({
        where: { artifactId, status: Not(In(OVER)) },
      })) > 0
    );
  }

  private async placeOf(id: string): Promise<BackupDestinationEntity> {
    const destination = await this.places.findOne({ where: { id } });
    if (!destination) throw new Error(`Backup destination ${id} is gone`);
    return destination;
  }

  private async listed(
    backup: Dump,
    destination: BackupDestinationEntity,
  ): Promise<string[]> {
    const [first] = this.relativeKeysOf(backup);
    const { keys } = await this.storage
      .forProvider(destination.provider as StorageBackendProvider)
      .listObjects(
        this.destinations.toCredentials(destination),
        first.slice(0, first.lastIndexOf('/') + 1),
      );
    return keys;
  }

  private relativeKeysOf({ engine, engineRef, applicationId }: Dump): string[] {
    return this.engines
      .forEngine(engine)
      .artifactObjectKeys(applicationId, engineRef);
  }

  private keysOf(backup: Dump, destination: BackupDestinationEntity): string[] {
    const root = trimSlashes(destination.pathPrefix);
    return this.relativeKeysOf(backup).map((key) =>
      root ? `${root}/${key}` : key,
    );
  }
}
