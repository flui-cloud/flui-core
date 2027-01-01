import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RestoreJobRepository } from '../repositories/restore-job.repository';
import { BackupArtifactRepository } from '../repositories/backup-artifact.repository';
import {
  CreateRestoreJobDto,
  RestorePreviewDto,
} from '../dto/create-restore-job.dto';
import { RestoreJobEntity } from '../entities/restore-job.entity';
import {
  RestoreJobStatus,
  RestoreTargetKind,
  RestorePlacement,
} from '../enums/restore-job.enum';
import {
  BackupEngineClass,
  isRetiredEngineClass,
} from '../enums/backup-engine-class.enum';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { BACKUP_QUEUE, BACKUP_JOB_TYPES } from '../backups.constants';
import { BackupDestinationsService } from './backup-destinations.service';
import { StorageBackendFactory } from '../../storage/factories/storage-backend.factory';
import { ArtifactLocationState } from '../enums/artifact-location-state.enum';
import { ContinuousBackupEngineRegistry } from './continuous-backup-engine.registry';
import {
  FROM_TEMPORARY_INSTANCE_CODE,
  isUnfinishedLastBackup,
  whereLastBackupIsFrom,
} from '../utils/last-backup.util';
import { placeOfDestination } from '../utils/destination-layout.util';

@Injectable()
export class RestoreJobsService {
  private readonly logger = new Logger(RestoreJobsService.name);

  constructor(
    private readonly repo: RestoreJobRepository,
    private readonly artifactRepo: BackupArtifactRepository,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly opRepo: Repository<InfrastructureOperationEntity>,
    @InjectQueue(BACKUP_QUEUE) private readonly queue: Queue,
    private readonly destinationsService: BackupDestinationsService,
    private readonly engines: ContinuousBackupEngineRegistry,
    private readonly storageFactory: StorageBackendFactory,
  ) {}

  async preview(dto: RestorePreviewDto): Promise<Record<string, any>> {
    const artifact = await this.artifactRepo.findArtifact(dto.artifactId);
    if (!artifact)
      throw new NotFoundException(`Artifact ${dto.artifactId} not found`);
    const loc = await this.artifactRepo.findLocation(
      dto.artifactId,
      dto.sourceDestinationId,
    );
    if (loc?.state !== ArtifactLocationState.AVAILABLE) {
      throw new NotFoundException(
        `No AVAILABLE location for artifact ${dto.artifactId} on destination ${dto.sourceDestinationId}`,
      );
    }
    const dest = await this.destinationsService.findById(
      dto.sourceDestinationId,
    );
    const backend = this.storageFactory.forProvider(dest.provider);
    const creds = this.destinationsService.toCredentials(dest);
    const usage = await backend.getUsage(creds, loc.objectKeyPrefix);
    return {
      manifestSummary: artifact.manifestSummary,
      sizeBytes: artifact.sizeBytes,
      itemCount: artifact.itemCount,
      sourceDestinationId: dest.id,
      objectsAtPrefix: usage.objectCount,
      bytesAtPrefix: usage.bytes,
    };
  }

  async create(
    userId: string,
    dto: CreateRestoreJobDto,
    landing: { projectId?: string } = {},
  ): Promise<RestoreJobEntity> {
    const artifact = await this.artifactRepo.findArtifact(dto.artifactId);
    if (!artifact)
      throw new NotFoundException(`Artifact ${dto.artifactId} not found`);

    if (artifact.engineClass === BackupEngineClass.PLATFORM) {
      throw new BadRequestException(
        'Platform (master) artifacts are operator-sealed and cannot be restored through this pipeline. ' +
          'Recover them offline with your age identity per the cold-rebuild runbook.',
      );
    }

    // Only databases are restored through here. Volume backups come back
    // through the application (`flui app backup restore`), which picks the
    // engine that wrote them.
    if (
      dto.targetKind !== RestoreTargetKind.DATABASE ||
      artifact.engineClass !== BackupEngineClass.DATABASE
    ) {
      throw new BadRequestException(
        isRetiredEngineClass(artifact.engineClass)
          ? 'This backup was written by the cluster backup engine Flui no longer has, and cannot be restored by Flui. ' +
            'Its data is still in the destination.'
          : 'Only a database backup is restored here (targetKind=database). ' +
            'Restore a volume backup from its application: `flui app backup restore`.',
      );
    }
    if (
      !(await this.isStoredOn(
        dto.sourceDestinationId,
        artifact.locations?.map((location) => location.destinationId) ?? [],
      ))
    ) {
      throw new NotFoundException(
        `Backup ${dto.artifactId} is not stored on destination ${dto.sourceDestinationId}`,
      );
    }
    if (
      isUnfinishedLastBackup(artifact) ||
      artifact.metadata?.deletionAskedAt
    ) {
      throw new BadRequestException(
        artifact.metadata?.deletionAskedAt
          ? 'This backup is being deleted, so it cannot be restored.'
          : 'This backup is not complete, so it cannot be restored.',
      );
    }
    const from = whereLastBackupIsFrom(artifact);
    if (from && !dto.fromTemporaryInstance) {
      throw new ConflictException({
        code: FROM_TEMPORARY_INSTANCE_CODE,
        message: `${from} To go on, ask again with \`fromTemporaryInstance\`.`,
      });
    }
    const placement = RestorePlacement.NEW;
    const newInstall = dto.targetSelector?.newInstall;
    if (!newInstall?.name || !newInstall?.clusterId) {
      throw new BadRequestException(
        'Database restore requires targetSelector.newInstall { name, clusterId }',
      );
    }
    if (
      dto.recoveryTargetTime &&
      this.engines.forEngine(artifact.engine).pointInTime === false
    ) {
      throw new BadRequestException(
        'This database is backed up by scheduled dumps, which restore the moment each was taken and ' +
          'nothing in between. Restore without a time, choosing the backup taken before the moment you need.',
      );
    }

    const op = await this.opRepo.save(
      this.opRepo.create({
        operationType: OperationType.RUN_RESTORE_JOB,
        status: OperationStatus.PENDING,
        resourceType: 'restore_job',
        userId,
        metadata: { artifactId: dto.artifactId },
        totalSteps: 5,
      }),
    );

    const entity = this.repo.create({
      userId,
      artifactId: dto.artifactId,
      sourceDestinationId: dto.sourceDestinationId,
      targetClusterId: dto.targetClusterId,
      targetKind: dto.targetKind,
      placement,
      targetSelector: {
        ...dto.targetSelector,
        // The project is never read from the request, which was not checked for it.
        newInstall: {
          name: newInstall.name,
          clusterId: newInstall.clusterId,
          ...(landing.projectId && { projectId: landing.projectId }),
          ...(newInstall.force && { force: true }),
        },
      },
      // What the row will say was done. Read from the artifact's own engine,
      // because that is the tool the recovery will actually run — a fixed
      // `pg_pitr` was right only while `database` had one implementation.
      strategy: this.engines.forEngine(artifact.engine).restoreStrategy,
      recoveryTargetTime: dto.recoveryTargetTime
        ? new Date(dto.recoveryTargetTime)
        : undefined,
      status: RestoreJobStatus.PENDING,
      infrastructureOperationId: op.id,
    });
    const saved = await this.repo.save(entity);

    await this.queue.add(BACKUP_JOB_TYPES.RUN_DB_RESTORE, {
      restoreJobId: saved.id,
      operationId: op.id,
    });
    return saved;
  }

  /** Two destinations may be the same place, registered twice with other keys. */
  private async isStoredOn(asked: string, stored: string[]): Promise<boolean> {
    if (stored.includes(asked)) return true;
    const [there, ...places] = await Promise.all(
      [asked, ...stored].map((id) =>
        this.destinationsService.findById(id).then(placeOfDestination),
      ),
    );
    return places.includes(there);
  }

  async findById(id: string): Promise<RestoreJobEntity> {
    const job = await this.repo.findById(id);
    if (!job) throw new NotFoundException(`RestoreJob ${id} not found`);
    return job;
  }

  async findOwn(userId: string, id: string): Promise<RestoreJobEntity> {
    const job = await this.findById(id);
    if (job.userId !== userId) {
      throw new NotFoundException(`RestoreJob ${id} not found`);
    }
    return job;
  }

  async listByUser(userId: string): Promise<RestoreJobEntity[]> {
    return this.repo.findByUser(userId);
  }
}
