import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BackupJobStatus } from '../enums/backup-job.enum';

export const INTERRUPTED_MESSAGE =
  'Interrupted: the cluster it ran on is no longer part of this installation, so it can never finish';

const UNFINISHED = [
  BackupJobStatus.PENDING,
  BackupJobStatus.RUNNING,
  BackupJobStatus.UPLOADING,
  BackupJobStatus.REPLICATING,
];

/**
 * A rebuilt installation inherits, from the backup it was made from, every job
 * that was running when that backup was taken. Their clusters are gone, so no
 * worker will ever finish them, and a policy whose last run reads "running"
 * hides whether its next one succeeds.
 */
@Injectable()
export class InterruptedJobsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(InterruptedJobsService.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      const closed = await this.closeJobsOfGoneClusters();
      if (closed > 0) {
        this.logger.log(
          `[backup-jobs] ${closed} unfinished job(s) of clusters no longer here marked interrupted`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `[backup-jobs] unfinished jobs of gone clusters not checked: ${(error as Error).message}`,
      );
    }
  }

  async closeJobsOfGoneClusters(): Promise<number> {
    const result = await this.dataSource.query(
      `UPDATE backup_jobs j
          SET status = $1, "finishedAt" = now(), "errorMessage" = $2
        WHERE j.status::text = ANY($3)
          AND NOT EXISTS (
            SELECT 1 FROM infrastructure_clusters c
             WHERE c.id = j."clusterId" AND c."deletedAt" IS NULL
          )`,
      [BackupJobStatus.CANCELLED, INTERRUPTED_MESSAGE, UNFINISHED],
    );
    return Array.isArray(result) ? Number(result[1] ?? 0) : 0;
  }
}
