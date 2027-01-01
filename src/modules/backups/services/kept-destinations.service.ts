import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, EntityTarget, In } from 'typeorm';
import { UserEntity } from '../../auth/entities/user.entity';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { StorageBackendFactory } from '../../storage/factories/storage-backend.factory';
import { WorkspaceCopyEntity } from '../../workspaces/entities/workspace-copy.entity';
import { WorkspaceEntity } from '../../workspaces/entities/workspace.entity';
import { CreateBackupDestinationDto } from '../dto/create-backup-destination.dto';
import { BackupArtifactLocationEntity } from '../entities/backup-artifact-location.entity';
import { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { BackupKeptDestinationEntity } from '../entities/backup-kept-destination.entity';
import { DestinationHealthStatus } from '../enums/destination-health.enum';
import {
  KeptDestination,
  KeptRecords,
  endAfterPause,
  keptDestinationRow,
  placeOf,
  restorableIn,
} from '../utils/kept-destination.util';

const CHUNK = 200;

/**
 * What Flui keeps of a storage it was told to forget, so that connecting the
 * same storage again brings its backups back. The password is in the files of
 * every backup there: a new one would open none of them.
 */
@Injectable()
export class KeptDestinationsService {
  private readonly logger = new Logger(KeptDestinationsService.name);

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly encryption: EncryptionService,
    private readonly storage: StorageBackendFactory,
  ) {}

  async list(userId: string): Promise<KeptDestination[]> {
    const rows = await this.db.manager.find(BackupKeptDestinationEntity, {
      where: { userId },
      order: { keptAt: 'DESC' },
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.destination.name,
      provider: row.destination.provider,
      endpoint: row.destination.endpoint,
      region: row.destination.region,
      bucket: row.destination.bucket,
      pathPrefix: row.destination.pathPrefix ?? null,
      backups: restorableIn(row.records),
      keptAt: new Date(row.keptAt).toISOString(),
    }));
  }

  /** In the same transaction that forgets the destination, before it does. */
  async keep(db: EntityManager, id: string): Promise<void> {
    const dest = await db.findOneByOrFail(BackupDestinationEntity, { id });
    const locations = await db.find(BackupArtifactLocationEntity, {
      where: { destinationId: id },
    });
    const ids = [...new Set(locations.map((l) => l.artifactId))];
    const artifacts = ids.length
      ? await db.find(BackupArtifactEntity, { where: { id: In(ids) } })
      : [];
    const workspaceCopies = await db.find(WorkspaceCopyEntity, {
      where: { destinationId: id, status: 'done' },
    });
    await db.save(BackupKeptDestinationEntity, {
      id,
      userId: dest.userId,
      place: placeOf(dest),
      passphraseEncrypted: dest.encryptionPassphraseEncrypted ?? null,
      destination: keptDestinationRow(dest),
      records: { artifacts, locations, workspaceCopies },
    });
  }

  async delete(id: string): Promise<void> {
    const { affected } = await this.db.manager.delete(
      BackupKeptDestinationEntity,
      { id },
    );
    if (!affected) {
      throw new NotFoundException(`Flui keeps nothing of destination ${id}`);
    }
    this.logger.log(`[destination-kept] ${id} deleted for good`);
  }

  forPlace(
    dto: Pick<CreateBackupDestinationDto, 'endpoint' | 'bucket' | 'pathPrefix'>,
  ): Promise<BackupKeptDestinationEntity | null> {
    return this.db.manager.findOne(BackupKeptDestinationEntity, {
      where: { place: placeOf(dto) },
      order: { keptAt: 'DESC' },
    });
  }

  /**
   * `entity` is the destination as it would be made new. It gets back the id,
   * the password and the backups it had, once its keys have opened the storage:
   * whoever cannot read the files has no claim on the list of them.
   */
  async reconnect(
    kept: BackupKeptDestinationEntity,
    entity: BackupDestinationEntity,
    dto: CreateBackupDestinationDto,
  ): Promise<BackupDestinationEntity> {
    this.refuseAnotherPassphrase(kept, dto);
    const opened = await this.storage.forProvider(dto.provider).testConnection({
      provider: dto.provider,
      endpoint: dto.endpoint,
      region: dto.region,
      bucket: dto.bucket,
      pathPrefix: dto.pathPrefix,
      forcePathStyle: entity.forcePathStyle,
      accessKey: dto.accessKey,
      secretKey: dto.secretKey,
    });
    if (!opened.healthy) {
      throw new BadRequestException(
        `Flui keeps the backups of ${kept.destination.name} for this storage, and these keys do not open it: ${opened.error ?? 'no answer'}`,
      );
    }

    const now = new Date();
    return this.db.transaction(async (db) => {
      const held = await db.findOne(BackupKeptDestinationEntity, {
        where: { id: kept.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!held) {
        throw new BadRequestException(
          'This storage has just been connected again, or what Flui kept of it deleted. Reload and try again.',
        );
      }
      const saved = await db.save(BackupDestinationEntity, {
        ...entity,
        id: held.id,
        encryptionMode: held.passphraseEncrypted
          ? held.destination.encryptionMode
          : entity.encryptionMode,
        encryptionPassphraseEncrypted:
          held.passphraseEncrypted ?? entity.encryptionPassphraseEncrypted,
        metadata: held.destination.metadata,
        healthStatus: DestinationHealthStatus.HEALTHY,
        lastHealthCheckAt: now,
      });
      await this.putBack(db, held.records, held.keptAt, now);
      await db.delete(BackupKeptDestinationEntity, { id: held.id });
      this.logger.log(
        `[destination-kept] ${saved.name} (${saved.id}) connected again with ${restorableIn(held.records)} backup(s)`,
      );
      return saved as BackupDestinationEntity;
    });
  }

  private refuseAnotherPassphrase(
    kept: BackupKeptDestinationEntity,
    dto: CreateBackupDestinationDto,
  ): void {
    if (!dto.encryptionPassphrase || !kept.passphraseEncrypted) return;
    const had = this.encryption.decrypt(kept.passphraseEncrypted);
    if (had === dto.encryptionPassphrase) return;
    throw new BadRequestException(
      `The backups already in this storage open with another password, which Flui has kept. Connect it without a passphrase and they can be restored, or delete what Flui keeps of ${kept.destination.name} first.`,
    );
  }

  private async putBack(
    db: EntityManager,
    records: KeptRecords,
    keptAt: Date,
    now: Date,
  ): Promise<void> {
    await this.insertMissing(
      db,
      BackupArtifactEntity,
      records.artifacts.map((a) => ({
        ...a,
        expiresAt: endAfterPause(a.expiresAt, keptAt, now),
      })),
    );
    await this.insertMissing(
      db,
      BackupArtifactLocationEntity,
      records.locations,
    );

    const copies = records.workspaceCopies;
    const owners = await this.stillThere(
      db,
      UserEntity,
      copies.map((c) => c.ownerUserId),
    );
    const workspaces = await this.stillThere(
      db,
      WorkspaceEntity,
      copies.map((c) => c.workspaceId),
    );
    await this.insertMissing(
      db,
      WorkspaceCopyEntity,
      copies
        .filter((c) => owners.has(c.ownerUserId))
        .map((c) => ({
          ...c,
          workspaceId:
            c.workspaceId && workspaces.has(c.workspaceId)
              ? c.workspaceId
              : null,
        })),
    );
  }

  private async insertMissing<T extends object>(
    db: EntityManager,
    entity: EntityTarget<T>,
    rows: T[],
  ): Promise<void> {
    for (let i = 0; i < rows.length; i += CHUNK) {
      await db
        .createQueryBuilder()
        .insert()
        .into(entity)
        .values(rows.slice(i, i + CHUNK) as never)
        .orIgnore()
        .execute();
    }
  }

  private async stillThere<T extends { id: string }>(
    db: EntityManager,
    entity: EntityTarget<T>,
    ids: Array<string | null>,
  ): Promise<Set<string>> {
    const wanted = [...new Set(ids.filter((id): id is string => !!id))];
    if (!wanted.length) return new Set();
    const rows = await db.find(entity, {
      where: { id: In(wanted) } as never,
      select: { id: true } as never,
    });
    return new Set(rows.map((r) => r.id));
  }
}
