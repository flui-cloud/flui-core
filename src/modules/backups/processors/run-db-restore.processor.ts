import { OnQueueFailed, Process, Processor } from '@nestjs/bull';
import { Logger, Optional } from '@nestjs/common';
import { Job } from 'bull';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStep,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { UserEntity } from '../../auth/entities/user.entity';
import { CatalogInstallerService } from '../../catalog/services/catalog-installer.service';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogAppDefinitionRepository } from '../../catalog/repositories/catalog-app-definition.repository';
import { DbPoolerService } from '../../catalog/services/db-pooler.service';
import { RestoreJobRepository } from '../repositories/restore-job.repository';
import { BackupArtifactRepository } from '../repositories/backup-artifact.repository';
import { BackupDestinationRepository } from '../repositories/backup-destination.repository';
import { ContinuousBackupEngineRegistry } from '../services/continuous-backup-engine.registry';
import { RestoreJobStatus } from '../enums/restore-job.enum';
import { BACKUP_QUEUE, BACKUP_JOB_TYPES } from '../backups.constants';
import { RestoreJobEntity } from '../entities/restore-job.entity';
import { RestoreAccessService } from '../services/restore-access.service';
import { RestoreProgressService } from '../services/restore-progress.service';
import { RestorePlacementService } from '../services/restore-placement.service';
import { RestoreEntryService } from '../services/restore-entry.service';
import { saidOnce } from '../utils/restore-expectation.util';
import {
  assertArtifactStillStored,
  assertTargetFitsArtifact,
} from '../utils/db-restore-checks.util';
import {
  RunRestoreJobData,
  Turn,
  OvertakenError,
  NotWrittenError,
  NoDataError,
  OVER,
  LONGEST_PAUSE_MS,
  pause,
} from './db-restore/restore-run';
import { DbRestorePlanner } from './db-restore/restore-planner';
import { DbRestoreLedger } from './db-restore/restore-ledger';
import { DbRestoreInstalls } from './db-restore/restore-installs';
import { DbRestoreDatabase } from './db-restore/restore-database';
import { DbRestoreEnding } from './db-restore/restore-ending';

const MAX_TIMES_DROPPED = 5;
/** Past this, one that cannot even be closed is only said to have failed. */
const GIVEN_UP_AFTER = 100;

/** Between two tries when the database of Flui itself does not answer. */
const UNANSWERED_PAUSE_MS = 10_000;

const LOADED_TWICE =
  'Flui was stopped while it loaded this backup, so it was loaded a second time: what was written in the new database in between may be gone.';

/**
 * Point-in-time restore of a database-class backup into a BRAND-NEW catalog
 * install, never in-place.
 *
 * The engine is read from the artifact, not from the source application: the
 * case this exists for is the one where that application, and possibly its
 * whole cluster, is gone. It goes back into the catalog entry it came from,
 * booted in restore mode through the env its engine builds, and gets its own
 * credentials back once the data is down.
 */
@Processor(BACKUP_QUEUE)
export class RunDbRestoreProcessor {
  private readonly logger = new Logger(RunDbRestoreProcessor.name);
  private readonly entries: RestoreEntryService;
  private readonly planner: DbRestorePlanner;
  private readonly ledger: DbRestoreLedger;
  private readonly installs: DbRestoreInstalls;
  private readonly database: DbRestoreDatabase;
  private readonly ending: DbRestoreEnding;

  constructor(
    @InjectRepository(InfrastructureOperationEntity)
    opRepo: Repository<InfrastructureOperationEntity>,
    @InjectRepository(ApplicationEntity)
    appRepo: Repository<ApplicationEntity>,
    @InjectRepository(CatalogInstallEntity)
    installRepo: Repository<CatalogInstallEntity>,
    @InjectRepository(UserEntity)
    userRepo: Repository<UserEntity>,
    private readonly restoreRepo: RestoreJobRepository,
    artifactRepo: BackupArtifactRepository,
    destRepo: BackupDestinationRepository,
    private readonly engines: ContinuousBackupEngineRegistry,
    definitionRepo: CatalogAppDefinitionRepository,
    installer: CatalogInstallerService,
    @Optional() poolers?: DbPoolerService,
    @Optional() access?: RestoreAccessService,
    @Optional() progress?: RestoreProgressService,
    @Optional() placement?: RestorePlacementService,
  ) {
    this.entries = new RestoreEntryService(definitionRepo);
    this.planner = new DbRestorePlanner(
      appRepo,
      this.restoreRepo,
      artifactRepo,
      destRepo,
    );
    this.ledger = new DbRestoreLedger(opRepo, this.restoreRepo);
    this.installs = new DbRestoreInstalls(
      installRepo,
      this.restoreRepo,
      artifactRepo,
      this.engines,
      installer,
      this.ledger,
      access,
      progress,
    );
    this.database = new DbRestoreDatabase(
      appRepo,
      userRepo,
      installRepo,
      this.restoreRepo,
      installer,
      this.ledger,
      this.installs,
      this.planner,
      progress,
      placement,
    );
    this.ending = new DbRestoreEnding(
      opRepo,
      installRepo,
      this.restoreRepo,
      this.ledger,
      this.installs,
      poolers,
    );
  }

  @Process(BACKUP_JOB_TYPES.RUN_DB_RESTORE)
  async handle(job: Job<RunRestoreJobData>): Promise<void> {
    const { restoreJobId, operationId } = job.data;
    this.logger.log(`[run-db-restore] Starting restoreJob=${restoreJobId}`);
    let closed: string | null;
    try {
      const mine = await this.ledger.takeTurn(job.data);
      if (!mine) return;
      closed = await this.runOrClose(mine, job.data.timesDropped ?? 0);
    } catch (err: any) {
      if (err instanceof OvertakenError) {
        this.logger.warn(
          `[run-db-restore] restoreJob=${restoreJobId} operation=${operationId} goes on elsewhere`,
        );
        return;
      }
      // Not how the restore ended but that it could not be written down: the
      // queue hands it over again, see `takenUpAgain`.
      this.logger.error(`[run-db-restore] Not closed: ${err?.message}`);
      await pause(
        Math.min(
          UNANSWERED_PAUSE_MS * (1 + (job.data.timesDropped ?? 0)),
          LONGEST_PAUSE_MS,
        ),
      );
      throw err;
    }
    if (closed) throw new Error(closed);
  }

  /** Why it failed, once that is written down, or null when it did not. */
  private async runOrClose(
    mine: Turn,
    timesDropped: number,
  ): Promise<string | null> {
    if (timesDropped > MAX_TIMES_DROPPED) {
      return this.ending.close(
        mine,
        'Flui was stopped too many times while it was restored',
      );
    }
    try {
      await this.run(mine);
      return null;
    } catch (err: any) {
      if (err instanceof OvertakenError || err instanceof NotWrittenError) {
        throw err;
      }
      this.logger.error(`[run-db-restore] Failed: ${err?.message}`);
      return this.ending.close(
        mine,
        err?.message ?? String(err),
        err instanceof NoDataError,
      );
    }
  }

  /**
   * The queue hands a job of a worker that died over once, and drops it the
   * second time: a long restore would stay half done for ever after two
   * restarts of Flui. It is picked up again until it has ended; past
   * MAX_TIMES_DROPPED only to be closed, past GIVEN_UP_AFTER only to be said
   * to have failed.
   */
  @OnQueueFailed({ name: BACKUP_JOB_TYPES.RUN_DB_RESTORE })
  async takenUpAgain(job: Job<RunRestoreJobData>): Promise<void> {
    const { restoreJobId, timesDropped = 0 } = job.data;
    let restore: RestoreJobEntity | null;
    try {
      restore = await this.restoreRepo.findById(restoreJobId);
    } catch {
      await job.retry();
      return;
    }
    if (!restore || OVER.includes(restore.status)) return;
    if (timesDropped >= GIVEN_UP_AFTER) {
      try {
        await this.ending.giveUp(job.data);
        return;
      } catch (err: any) {
        this.logger.error(`[run-db-restore] Not given up: ${err?.message}`);
      }
    }
    await job.update({ ...job.data, timesDropped: timesDropped + 1 });
    await job.retry();
  }

  private async run(mine: Turn): Promise<void> {
    const { restoreJobId, operationId } = mine;
    const ctx = await this.planner.loadContext(restoreJobId);
    const engine = this.engines.forEngine(ctx.artifact.engine);
    const standing = await this.installs.standingInstall(restoreJobId);
    if (standing && this.installs.isLoaded(standing)) {
      await this.ending.markLoaded(mine, standing);
      await this.ending.finish(mine, standing);
      return;
    }
    if (ctx.restore.errorMessage) {
      throw new NoDataError(ctx.restore.errorMessage);
    }
    if (!standing) await this.installs.assertNothingWasMade(ctx.restore);
    await this.restoreRepo.update(restoreJobId, {
      status: RestoreJobStatus.RESTORING,
      startedAt: new Date(),
    });
    await this.ledger.setStep(
      operationId,
      OperationStep.RESTORE_SELECT_SOURCE,
      10,
    );

    assertArtifactStillStored(ctx.artifact, ctx.dest.id);
    assertTargetFitsArtifact(
      ctx.artifact,
      ctx.requestedTarget,
      engine.pointInTime,
    );
    const entry = await this.entries.entryFor(
      ctx.artifact,
      ctx.sourceApp,
      engine,
      ctx.restore.userId,
    );
    if (entry.unchecked) {
      this.logger.warn(
        `[run-db-restore] restoreJob=${restoreJobId}: ${entry.unchecked}`,
      );
    }
    const refused = engine.restoreProblem?.();
    if (refused) throw new Error(`${refused} Nothing was created.`);
    const plan = await this.planner.initialPlan(ctx, engine);
    const envFor = this.planner.restoreEnvBuilder(ctx, engine, entry);
    const firstEnv = envFor(plan);
    if (!engine.loadIntoRestored) {
      this.planner.assertBootsFromBackup(engine, entry, firstEnv);
    }
    // Written before anything was made, it is of the one that stands.
    const told = ctx.restore.previewResult;
    if (standing && told?.createdInstallId !== standing.id) {
      await this.restoreRepo.update(restoreJobId, {
        previewResult: {
          ...this.planner.expectation(ctx, engine, entry, plan),
          ...told,
          createdInstallId: standing.id,
        },
      });
    }

    await this.ledger.setStep(
      operationId,
      OperationStep.RESTORE_INSTALL_TARGET,
      30,
    );
    const { install, warning } = await this.database.installRestored(
      mine,
      ctx,
      engine,
      entry,
      { initial: plan, envFor, firstEnv, standing },
    );
    const newAppId = install.applicationIds?.[0];
    if (!newAppId) throw new Error('The new database has no application');

    await this.ledger.setStep(
      operationId,
      OperationStep.RESTORE_POSTPROCESS,
      85,
    );
    const loaded = await this.database.loadDump(
      mine,
      ctx,
      engine,
      install,
      entry.sameNames,
    );
    this.installs.arrived.set(
      install.id,
      saidOnce(
        loaded?.tables === 0
          ? 'This backup holds no tables, so the new database is empty.'
          : null,
        loaded?.twice ? LOADED_TWICE : null,
        loaded?.left,
        warning,
      ),
    );
    await this.ending.markLoaded(mine, install);
    await this.ending.finish(mine, install);
  }
}
