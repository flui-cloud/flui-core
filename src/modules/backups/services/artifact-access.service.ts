import { Injectable, NotFoundException } from '@nestjs/common';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import {
  applicationAccessWithheld,
  hasApplicationLimits,
} from '../../auth/utils/credential-ceiling.util';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { BackupArtifactRepository } from '../repositories/backup-artifact.repository';
import { BackupDestinationRepository } from '../repositories/backup-destination.repository';
import { BackupJobRepository } from '../repositories/backup-job.repository';

/**
 * A backup holds the data of the application it was taken from, so it is
 * reached by whoever reaches that data. Once the application is gone, it
 * belongs to whoever owns the backup or the destination that holds it.
 */
@Injectable()
export class ArtifactAccessService {
  constructor(
    private readonly artifacts: BackupArtifactRepository,
    private readonly jobs: BackupJobRepository,
    private readonly destinations: BackupDestinationRepository,
    private readonly applications: ApplicationsRepository,
    private readonly access: ApplicationAccessService,
  ) {}

  /** The same refusal for a backup out of reach and for one that does not exist. */
  async assertReaches(
    user: AuthenticatedUser,
    artifactId: string,
  ): Promise<void> {
    const artifact = await this.artifacts.findArtifact(artifactId);
    if (!artifact || !(await this.reachable(user, [artifact])).length) {
      throw new NotFoundException(`Backup ${artifactId} not found`);
    }
  }

  async reachable(
    user: AuthenticatedUser,
    artifacts: BackupArtifactEntity[],
  ): Promise<BackupArtifactEntity[]> {
    if (user.isAdmin && !hasApplicationLimits(user)) return artifacts;

    const sourceIds = artifacts
      .map(sourceOf)
      .filter((id): id is string => !!id);
    const existing = await this.applications.findByIdsLite([
      ...new Set(sourceIds),
    ]);
    const bySource = new Map<string, boolean>();
    for (const app of existing) {
      bySource.set(
        app.id,
        await this.access.can(user, IAM_PERMISSION.DATA_ACCESS, app),
      );
    }

    const kept: BackupArtifactEntity[] = [];
    for (const artifact of artifacts) {
      const reaches =
        bySource.get(sourceOf(artifact) ?? '') ??
        (await this.reachesWithoutSource(user, artifact));
      if (reaches) kept.push(artifact);
    }
    return kept;
  }

  private async reachesWithoutSource(
    user: AuthenticatedUser,
    artifact: BackupArtifactEntity,
  ): Promise<boolean> {
    const source = sourceOf(artifact);
    if (applicationAccessWithheld(user, source ?? '', null)) return false;
    if (user.isAdmin) return true;
    if (!source && artifact.engineClass !== BackupEngineClass.DATABASE) {
      return true;
    }
    const person = ownerUserIdFor(user.userId);
    if (!person) return false;
    const job = await this.jobs.findById(artifact.backupJobId);
    if (job?.userId === person) return true;
    for (const location of artifact.locations ?? []) {
      const destination = await this.destinations.findById(
        location.destinationId,
      );
      if (destination?.userId === person) return true;
    }
    return false;
  }
}

/** The manifest comes first: it names the application a restore reads. */
function sourceOf(artifact: BackupArtifactEntity): string | undefined {
  const manifest = artifact.manifestSummary ?? {};
  return (
    manifest.applicationId ||
    artifact.applicationId ||
    manifest.restorePointFor ||
    undefined
  );
}
