import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BackupJobStatus } from '../enums/backup-job.enum';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';

export const INTERRUPTED_MESSAGE =
  'Interrupted: the cluster it ran on is no longer part of this installation, so it can never finish';

const UNFINISHED = [
  BackupJobStatus.PENDING,
  BackupJobStatus.RUNNING,
  BackupJobStatus.UPLOADING,
  BackupJobStatus.REPLICATING,
];

const CLOSED_AS: [OperationStatus, BackupJobStatus[]][] = [
  [
    OperationStatus.COMPLETED,
    [BackupJobStatus.COMPLETED, BackupJobStatus.PARTIALLY_COMPLETED],
  ],
  [OperationStatus.FAILED, [BackupJobStatus.FAILED]],
  [OperationStatus.CANCELLED, [BackupJobStatus.CANCELLED]],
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
    try {
      await this.closeOperationsOfFinishedJobs();
    } catch (error) {
      this.logger.warn(
        `[backup-jobs] operations of finished jobs not closed: ${(error as Error).message}`,
      );
    }
  }

  /** Earlier releases left the operation of some finished jobs open. */
  async closeOperationsOfFinishedJobs(): Promise<void> {
    for (const [status, jobs] of CLOSED_AS) {
      await this.dataSource.query(
        `UPDATE infrastructure_operations o
            SET status = $1, "completedAt" = j."finishedAt"
           FROM backup_jobs j
          WHERE j."infrastructureOperationId"::text = o.id::text
            AND j.status::text = ANY($2)
            AND o.status::text = ANY($3)`,
        [status, jobs, [OperationStatus.PENDING, OperationStatus.IN_PROGRESS]],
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
