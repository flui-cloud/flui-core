import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
} from '../../../infrastructure/servers/entities/infrastructure-operations.entity';
import { RestoreJobRepository } from '../../repositories/restore-job.repository';
import { RestoreJobStatus } from '../../enums/restore-job.enum';
import {
  RunRestoreJobData,
  Turn,
  OvertakenError,
  NotWrittenError,
  DELETED,
  OVER,
  LONGEST_PAUSE_MS,
  pause,
} from './restore-run';

const WRITE_TRIES = 10;

/** What is written of a restore, and by which worker. */
export class DbRestoreLedger {
  private readonly logger = new Logger('RunDbRestoreProcessor');

  constructor(
    private readonly opRepo: Repository<InfrastructureOperationEntity>,
    private readonly restoreRepo: RestoreJobRepository,
  ) {}

  /** Null when nothing of it is left to do: it is handed over again when the worker that had it died. */
  async takeTurn({
    restoreJobId,
    operationId,
  }: RunRestoreJobData): Promise<Turn | null> {
    const restore = await this.restoreRepo.findById(restoreJobId);
    if (restore && OVER.includes(restore.status)) return null;
    const turn = randomUUID();
    await this.restoreRepo.update(restoreJobId, { turn });
    return { restoreJobId, operationId, turn };
  }

  async assertTurn({ restoreJobId, turn }: Turn): Promise<void> {
    const restore = await this.restoreRepo.findById(restoreJobId);
    if (restore?.turn && restore.turn !== turn) throw new OvertakenError();
  }

  async setStep(
    operationId: string,
    step: OperationStep,
    progress: number,
  ): Promise<void> {
    try {
      await this.opRepo.update(operationId, {
        currentStep: step,
        progress,
        status: OperationStatus.IN_PROGRESS,
        startedAt: progress <= 10 ? new Date() : undefined,
      });
    } catch (err: any) {
      // Only what is shown meanwhile: no reason to give a restore up.
      this.logger.warn(`[run-db-restore] step not shown: ${err?.message}`);
    }
  }

  async markFailed(
    { restoreJobId, operationId }: Turn,
    errorMessage: string,
  ): Promise<void> {
    await this.opRepo.update(operationId, {
      status: OperationStatus.FAILED,
      errorMessage,
      completedAt: new Date(),
    });
    // Last, as nothing is done any more for one that is over.
    await this.restoreRepo.update(restoreJobId, {
      status: RestoreJobStatus.FAILED,
      errorMessage,
      finishedAt: new Date(),
    });
  }

  /** For what is written once the data is back. */
  async keepTrying(write: () => Promise<void>): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        return await write();
      } catch (err: any) {
        if (err instanceof OvertakenError || err?.message === DELETED) {
          throw err;
        }
        this.logger.warn(`[run-db-restore] Not written: ${err?.message}`);
        if (tries >= WRITE_TRIES) {
          throw new NotWrittenError(
            `The data is back, but that could not be written down: ${err?.message}`,
          );
        }
        await pause(Math.min(tries * 5_000, LONGEST_PAUSE_MS));
      }
    }
  }
}
