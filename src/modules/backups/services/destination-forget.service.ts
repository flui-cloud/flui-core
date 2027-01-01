import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In } from 'typeorm';
import { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import { BackupArtifactLocationEntity } from '../entities/backup-artifact-location.entity';
import { BackupClusterProtectionEntity } from '../entities/backup-cluster-protection.entity';
import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { BackupPolicyDestinationEntity } from '../entities/backup-policy-destination.entity';
import { BackupPolicyEntity } from '../entities/backup-policy.entity';
import { ArtifactLocationState } from '../enums/artifact-location-state.enum';
import {
  BackupEngineClass,
  isRetiredEngineClass,
} from '../enums/backup-engine-class.enum';
import {
  DestinationForgetPlan,
  DestinationForgetResult,
  encryptedCounts,
  inUseRefusal,
  madeByFluiRefusal,
} from '../utils/destination-forget.util';
import { provisionedByFlui } from '../utils/destination-release.util';
import { BackupAlertService } from './backup-alert.service';
import { DestinationUsesService } from './destination-uses.service';
import { KeptDestinationsService } from './kept-destinations.service';
import { PlatformReadinessService } from './platform-readiness.service';

const RESTORABLE = [
  ArtifactLocationState.AVAILABLE,
  ArtifactLocationState.VERIFIED,
];

interface Reading {
  plan: DestinationForgetPlan;
  leaving: BackupPolicyEntity[];
}

/**
 * Takes a destination on a person's own storage off Flui, with Flui's record of
 * the backups in it. It never talks to the storage: the files stay, and a
 * bucket or key that no longer exists is the very case it is for. Unless it is
 * for good, the password and the list of the backups are kept aside, and come
 * back with the storage.
 */
@Injectable()
export class DestinationForgetService {
  private readonly logger = new Logger(DestinationForgetService.name);

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly uses: DestinationUsesService,
    private readonly alerts: BackupAlertService,
    private readonly kept: KeptDestinationsService,
    private readonly readiness: PlatformReadinessService,
  ) {}

  async plan(id: string): Promise<DestinationForgetPlan> {
    return (await this.read(this.db.manager, id)).plan;
  }

  async forget(id: string, forGood = false): Promise<DestinationForgetResult> {
    const { plan, leaving, backupsForgotten } = await this.db.transaction(
      async (db) => {
        // Held so that no schedule can start using it between the check and the end.
        await db.query(
          `SELECT 1 FROM "backup_destinations" WHERE "id" = $1 FOR UPDATE`,
          [id],
        );
        const { plan, leaving } = await this.read(db, id);
        if (plan.usedBy.length) throw new ConflictException(plan.refusal);
        if (plan.refusal) throw new BadRequestException(plan.refusal);
        if (!forGood) await this.kept.keep(db, id);

        if (leaving.length) {
          await db.delete(BackupPolicyEntity, {
            id: In(leaving.map((p) => p.id)),
          });
        }
        await db.delete(BackupPolicyDestinationEntity, { destinationId: id });
        await db.delete(BackupClusterProtectionEntity, { destinationId: id });
        await db.update(
          BackupClusterProtectionEntity,
          { replicaDestinationId: id },
          { replicaDestinationId: null },
        );
        const backupsForgotten = await this.forgetBackups(db, id);
        await db.delete(BackupDestinationEntity, { id });
        return { plan, leaving, backupsForgotten };
      },
    );
    for (const policy of leaving) await this.alerts.policyDeleted(policy);
    this.logger.log(
      `[destination-forget] ${plan.name} (${id}): ${backupsForgotten} backup record(s) and ${leaving.length} stopped polic(ies) removed, files in ${plan.bucket} untouched, password ${forGood ? 'deleted' : 'kept aside'}`,
    );
    return {
      destinationId: id,
      name: plan.name,
      bucket: plan.bucket,
      pathPrefix: plan.pathPrefix,
      backupsForgotten: plan.backups,
      schedulesRemoved: leaving.length,
      kept: !forGood,
    };
  }

  private async read(db: EntityManager, id: string): Promise<Reading> {
    const dest = await db.findOne(BackupDestinationEntity, { where: { id } });
    if (!dest) throw new NotFoundException(`BackupDestination ${id} not found`);

    const { usedBy, leaving } = await this.uses.of(db, id);
    const held = await this.backupsOnlyHere(db, id);
    const workspaceBackups = await this.workspaceBackups(db, id);
    const sum = (rows: typeof held) =>
      rows.reduce((total, row) => total + row.count, 0);

    return {
      leaving,
      plan: {
        destinationId: dest.id,
        name: dest.name,
        bucket: dest.bucket,
        pathPrefix: dest.pathPrefix ?? null,
        refusal: provisionedByFlui(dest)
          ? madeByFluiRefusal(dest)
          : inUseRefusal(dest.name, usedBy),
        usedBy: provisionedByFlui(dest) ? [] : usedBy,
        backups: sum(held) + workspaceBackups,
        platformBackups: sum(
          held.filter((h) => h.engineClass === BackupEngineClass.PLATFORM),
        ),
        workspaceBackups,
        encrypted: encryptedCounts([
          ...held,
          { mode: dest.encryptionMode, count: workspaceBackups },
        ]),
        schedulesRemoved: leaving.map((p) => p.name),
        ownBackupOn: await this.readiness.hasUsableBackup(),
      },
    };
  }

  private async backupsOnlyHere(
    db: EntityManager,
    id: string,
  ): Promise<Array<{ engineClass: string; mode: string; count: number }>> {
    const rows: Array<{ engineClass: string; mode: string; count: number }> =
      await db
        .createQueryBuilder(BackupArtifactEntity, 'a')
        .innerJoin('a.locations', 'here')
        .where('here.destinationId = :id AND here.state IN (:...kept)', {
          id,
          kept: RESTORABLE,
        })
        .andWhere(
          (qb) =>
            `NOT EXISTS ${qb
              .subQuery()
              .select('1')
              .from(BackupArtifactLocationEntity, 'other')
              .where('other.artifactId = a.id')
              .andWhere('other.destinationId <> :id')
              .andWhere('other.state IN (:...kept)')
              .getQuery()}`,
        )
        .select('a.engineClass', 'engineClass')
        .addSelect('a.encryptionMode', 'mode')
        .addSelect('count(*)::int', 'count')
        .groupBy('a.engineClass')
        .addGroupBy('a.encryptionMode')
        .getRawMany();
    return rows.filter((r) => !isRetiredEngineClass(r.engineClass));
  }

  private async workspaceBackups(
    db: EntityManager,
    id: string,
  ): Promise<number> {
    const [{ count }] = await db.query(
      `SELECT count(*)::int AS count FROM "workspace_copies" WHERE "destinationId" = $1 AND "status" = 'done'`,
      [id],
    );
    return count;
  }

  /** What is also kept elsewhere stays; the runs themselves stay as history. */
  private async forgetBackups(db: EntityManager, id: string): Promise<number> {
    const here = await db.find(BackupArtifactLocationEntity, {
      where: { destinationId: id },
      select: { id: true, artifactId: true },
    });
    if (!here.length) return 0;
    await db.delete(BackupArtifactLocationEntity, { destinationId: id });
    await db.query(
      `DELETE FROM "backup_artifacts" a WHERE a."id" = ANY($1)
         AND NOT EXISTS (SELECT 1 FROM "backup_artifact_locations" l WHERE l."artifactId" = a."id")`,
      [here.map((l) => l.artifactId)],
    );
    return here.length;
  }
}
