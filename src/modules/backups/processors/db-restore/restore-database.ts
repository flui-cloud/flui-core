import { Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import { OperationStep } from '../../../infrastructure/servers/entities/infrastructure-operations.entity';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { UserEntity } from '../../../auth/entities/user.entity';
import { CatalogInstallerService } from '../../../catalog/services/catalog-installer.service';
import { CatalogInstallEntity } from '../../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../../catalog/enums/catalog-install-status.enum';
import {
  POOLED_CATALOG_SLUG,
  mirrorPoolerOptions,
} from '../../../catalog/utils/catalog-options.util';
import { RestoreJobRepository } from '../../repositories/restore-job.repository';
import {
  ContinuousBackupEngine,
  LoadNotSeenError,
  LoadedDump,
  RestoreRefusal,
} from '../../services/continuous-backup-engine.interface';
import { DbRestorePlan } from '../../utils/db-restore-plan.util';
import { RestoreProgressService } from '../../services/restore-progress.service';
import { RestorePlacementService } from '../../services/restore-placement.service';
import { RestoreEntry } from '../../services/restore-entry.service';
import { saidOnce } from '../../utils/restore-expectation.util';
import {
  DbRestoreContext,
  everythingArchivedPlan,
} from '../../utils/db-restore-checks.util';
import {
  Turn,
  OvertakenError,
  NoDataError,
  DELETED,
  LEAVING,
  pause,
  sentence,
  firstStillThere,
} from './restore-run';
import { ClusterCapacityError } from '../../../catalog/utils/cluster-capacity.error';
import { DbRestorePlanner } from './restore-planner';
import { DbRestoreLedger } from './restore-ledger';
import { DbRestoreInstalls } from './restore-installs';

const INSTALL_POLL_INTERVAL_MS = 5_000;
/** Longer than the install itself takes to give up, a slow image download included. */
const INSTALL_POLL_TIMEOUT_MS = 30 * 60 * 1000;

interface Attempt {
  install: CatalogInstallEntity;
  /** Why the database will not come up, or null when it is there. */
  failed: string | null;
  warning?: string | null;
  refused?: RestoreRefusal | null;
}

/** What a restore begins with. */
interface RestoreStart {
  initial: DbRestorePlan;
  envFor: (p: DbRestorePlan) => Record<string, string>;
  firstEnv: Record<string, string>;
  /** Made by an earlier run of this one. */
  standing: CatalogInstallEntity | null;
}

const sayHowToGoOn = (err: unknown): never => {
  if (!(err instanceof ClusterCapacityError)) throw err;
  throw new Error(
    `${err.message} To restore it even so, start the restore again and accept that the cluster is short of memory (\`--force\` on the command line).`,
  );
};

/** Makes the new database and waits for its data. */
export class DbRestoreDatabase {
  private readonly logger = new Logger('RunDbRestoreProcessor');

  constructor(
    private readonly appRepo: Repository<ApplicationEntity>,
    private readonly userRepo: Repository<UserEntity>,
    private readonly installRepo: Repository<CatalogInstallEntity>,
    private readonly restoreRepo: RestoreJobRepository,
    private readonly installer: CatalogInstallerService,
    private readonly ledger: DbRestoreLedger,
    private readonly installs: DbRestoreInstalls,
    private readonly planner: DbRestorePlanner,
    private readonly progress?: RestoreProgressService,
    private readonly placement?: RestorePlacementService,
  ) {}

  async installRestored(
    mine: Turn,
    ctx: DbRestoreContext,
    engine: ContinuousBackupEngine,
    entry: RestoreEntry,
    { initial, envFor, firstEnv, standing }: RestoreStart,
  ): Promise<Attempt> {
    const { restoreJobId, operationId } = mine;
    const { restore, newInstall } = ctx;
    // installer.install() persists the email onto the install row, and the
    // owning namespace is derived from it downstream in CatalogInstallProcessor
    // — a queue processor has no request principal to read it off, so it has
    // to be looked up here or every restore fails placement.
    const triggeringUser = await this.userRepo.findOne({
      where: { id: restore.userId },
    });
    const left: string[] = [];
    const discard = async (install: CatalogInstallEntity) => {
      if (await this.installs.remove(mine, install)) return;
      left.push(firstStillThere(install.displayName));
    };
    const attempt = async (p: DbRestorePlan, env = envFor(p)) => {
      await this.ledger.assertTurn(mine);
      const expected = this.planner.expectation(ctx, engine, entry, p);
      const warning = saidOnce(expected.warning, ...left);
      const preview = { ...expected, ...(warning ? { warning } : {}) };
      await this.restoreRepo.update(restoreJobId, {
        previewResult: { ...preview },
      });
      // A copy that is restored alone was taken before the moment.
      const until =
        p.recoveryTargetTime ?? (p.restoreSet && ctx.requestedTarget);
      const { install } = await this.installer
        .install(
          entry.slug,
          {
            clusterId: newInstall.clusterId,
            projectId: newInstall.projectId,
            displayName: newInstall.name,
            envOverrides: env,
            force: newInstall.force,
            allowMasterPlacement: await this.placement?.mayUseMaster(
              newInstall.clusterId,
              restore.userId,
            ),
            options:
              entry.slug === POOLED_CATALOG_SLUG
                ? mirrorPoolerOptions(ctx.sourceApp)
                : undefined,
          },
          restore.userId,
          triggeringUser?.email,
          undefined,
          {
            job: restoreJobId,
            ...entry.takes,
            ...(until ? { until: until.toISOString() } : {}),
          },
        )
        .catch(sayHowToGoOn);
      await this.restoreRepo.update(restoreJobId, {
        previewResult: { ...preview, createdInstallId: install.id },
      });
      return this.untilThere(engine, install.id);
    };

    await this.ledger.setStep(
      operationId,
      OperationStep.RESTORE_WATCH_PROGRESS,
      60,
    );
    let plan = initial;
    let copiedBefore: Date | null = null;
    let made: Attempt;
    if (standing) {
      made = await this.untilThere(engine, standing.id);
    } else {
      copiedBefore = await this.planner.lastCopyAt(ctx);
      made = await attempt(plan, firstEnv);
    }
    for (let again = true; ; again = false) {
      if (made.failed && (await this.installs.isDeleted(made.install.id))) {
        throw new Error(DELETED);
      }
      // Past the last archived commit, Postgres stops with an error instead of
      // at the end: nothing archived by then came after the moment.
      let endsBefore = false;
      if (
        made.failed &&
        plan.mode === 'point-in-time' &&
        (await this.endedBeforeTarget(engine, made.install))
      ) {
        this.logger.log(
          `[run-db-restore] restoreJob=${restoreJobId}: nothing archived after ${plan.recoveryTargetTime?.toISOString()} — restoring everything archived instead`,
        );
        await this.ledger.assertTurn(mine);
        await discard(made.install);
        plan = {
          ...everythingArchivedPlan(
            ctx.artifact.engineRef ?? null,
            engine.replaysToEndWithoutTarget,
          ),
          endsBeforeMoment: true,
          savedUpTo: plan.savedUpTo,
          unasked: plan.unasked,
        };
        endsBefore = true;
        made = await attempt(plan);
      }
      // Changes go on reaching the storage while a database is made of it, so
      // "everything archived" may have come to mean more than it did. By now
      // one of them is after the moment, and this time the recovery meets it.
      if (
        made.failed ||
        (await this.keepsTheMoment(
          ctx,
          engine,
          made,
          endsBefore ? copiedBefore : null,
        ))
      ) {
        break;
      }
      await this.ledger.assertTurn(mine);
      await discard(made.install);
      if (!again) {
        throw new NoDataError(
          'Flui could not make sure that the new database has nothing from after the moment you chose, so it removed it. Restore again, or restore without a time.',
        );
      }
      this.logger.log(
        `[run-db-restore] restoreJob=${restoreJobId}: it has changes made after ${ctx.requestedTarget.toISOString()}, or cannot say — restoring again up to then`,
      );
      plan = {
        mode: 'point-in-time',
        recoveryTargetTime: ctx.requestedTarget,
        unasked: plan.unasked,
      };
      copiedBefore = await this.planner.lastCopyAt(ctx);
      made = await attempt(plan);
    }
    if (made.failed && (await this.onlyItsLogIsLost(ctx, engine, plan, made))) {
      this.logger.warn(
        `[run-db-restore] restoreJob=${restoreJobId}: ${made.refused.missingLog} never arrived, so ${ctx.artifact.engineRef} is restored on its own`,
      );
      await discard(made.install);
      plan = {
        mode: 'latest',
        restoreSet: ctx.artifact.engineRef,
        unasked: plan.unasked,
        lostLog: true,
        originalStays: await this.isStillThere(ctx.sourceAppId),
      };
      made = await attempt(plan);
    }
    if (!made.failed) return made;
    const reason =
      made.refused?.said ?? (await this.restoreFailure(engine, made.install));
    const Ended = made.refused ? NoDataError : Error;
    throw new Ended(
      sentence(
        `The restored database did not start: ${reason ?? made.failed}`,
      ) +
        (!reason && plan.mode === 'point-in-time'
          ? ` If nothing was written after ${plan.recoveryTargetTime?.toISOString()}, restore without a time to recover everything that was archived.`
          : ''),
    );
  }

  /**
   * Whether what came back ends by the moment that was chosen. One that was
   * told to stop there does; of one that replayed all there was, only the
   * database itself can say, and one of an earlier run may be either. A copy
   * taken after the moment is as good when it was finished before a recovery
   * that looked for a change after the moment, and found none.
   */
  private async keepsTheMoment(
    { requestedTarget }: DbRestoreContext,
    engine: ContinuousBackupEngine,
    { install }: Attempt,
    nothingAfterItUntil: Date | null,
  ): Promise<boolean> {
    if (
      !requestedTarget ||
      engine.pointInTime === false ||
      engine.loadIntoRestored ||
      install.restored?.until === requestedTarget.toISOString()
    ) {
      return true;
    }
    const last = await engine.lastChangeOf?.(install.applicationIds?.[0]);
    if (!last) return false;
    return (
      last.at <= requestedTarget ||
      (last.beforeCopy &&
        !!nothingAfterItUntil &&
        last.at <= nothingAfterItUntil)
    );
  }

  /**
   * A copy is whole on its own, so without the log it ends in it can come back
   * as it was: only for a database that cannot save that log any more, when no
   * moment was asked for, and when the storage says the same as the restore.
   */
  private async onlyItsLogIsLost(
    ctx: DbRestoreContext,
    engine: ContinuousBackupEngine,
    plan: DbRestorePlan,
    { refused }: Attempt,
  ): Promise<boolean> {
    if (
      !refused?.missingLog ||
      !plan.unasked ||
      plan.mode !== 'latest' ||
      plan.restoreSet ||
      ctx.requestedTarget ||
      !ctx.artifact.engineRef ||
      !engine.copyStandsAlone
    ) {
      return false;
    }
    // Once not answering is not gone: it can save the log it still has.
    const answers = await engine.info(ctx.sourceAppId, ctx.summary).then(
      () => true,
      () => false,
    );
    if (answers) {
      refused.said =
        'The changes in progress when the copy was taken are not in the backup storage. ' +
        'The original database answers again and may still have them: take a new backup of it, then restore that one.';
      return false;
    }
    return engine
      .copyStandsAlone(
        ctx.sourceAppId,
        this.planner.storedBase(ctx),
        refused.missingLog,
      )
      .catch((err: any) => {
        this.logger.warn(
          `[run-db-restore] restoreJob=${ctx.restoreJobId}: storage not listed: ${err?.message}`,
        );
        return false;
      });
  }

  private isStillThere(appId: string): Promise<boolean> {
    return this.appRepo.findOne({ where: { id: appId } }).then(
      (app) => !!app,
      () => true,
    );
  }

  /** The last reason it gave, asked at each look: it is not there for long. */
  private refusalOf(
    engine: ContinuousBackupEngine,
  ): (appId?: string) => Promise<RestoreRefusal | null> {
    let last: RestoreRefusal | null = null;
    return async (appId) => {
      if (appId && engine.restoreRefused) {
        const seen = await engine.restoreRefused(appId).catch(() => null);
        if (seen) last = seen === 'laid' ? null : seen;
      }
      return last;
    };
  }

  /** Waits for as long as the data is being laid down and the log replayed. */
  private async untilThere(
    engine: ContinuousBackupEngine,
    installId: string,
  ): Promise<Attempt> {
    const refusal = this.refusalOf(engine);
    const install = await this.waitForInstall(installId, refusal);
    const appId = install.applicationIds?.[0];
    if (install.status !== CatalogInstallStatus.RUNNING) {
      return {
        install,
        failed: install.errorMessage ?? 'it did not come up',
        refused: await refusal(appId),
      };
    }
    if (engine.loadIntoRestored || !appId) return { install, failed: null };
    const look = this.progress?.follow(appId);
    // Asked for hours: one time that Flui could not look it up says nothing.
    const gone = () => this.installs.isDeleted(installId).catch(() => false);
    try {
      for (let ready = !look; !ready; ) {
        const seen = await look();
        ready = seen.ready;
        if (ready) break;
        if (await gone()) throw new Error(DELETED);
        const refused = await refusal(appId);
        if (seen.stopped) return { install, failed: seen.stopped, refused };
        await pause(INSTALL_POLL_INTERVAL_MS);
      }
      // The recovered accounts are the source's, so the new install's own
      // password does not open it: put right here by the engines that can
      // only do it once the server is up.
      const warning = await engine.reconcileAfterRestore?.(
        appId,
        look &&
          (async () => ((await gone()) ? DELETED : (await look()).stopped)),
      );
      return { install, failed: null, warning: warning || null };
    } catch (err: any) {
      return { install, failed: err?.message ?? String(err) };
    }
  }

  async loadDump(
    mine: Turn,
    ctx: DbRestoreContext,
    engine: ContinuousBackupEngine,
    { id, applicationIds: [newAppId] }: CatalogInstallEntity,
    sameNames: boolean,
  ): Promise<(LoadedDump & { twice: boolean }) | null> {
    if (!engine.loadIntoRestored) return null;
    if (!ctx.artifact.engineRef) {
      throw new NoDataError('The backup does not name the dump it holds');
    }
    await engine.awaitWritable?.(newAppId);
    const { restoreJobId } = mine;
    const { previewResult } = await this.restoreRepo.findById(restoreJobId);
    // An earlier worker was at it, and may have loaded it whole before it died.
    const again = previewResult?.loading === id;
    const done =
      again &&
      (await engine
        .loadedAlready?.(newAppId, ctx.artifact.engineRef)
        .catch(() => null));
    if (done) return { ...done, twice: false };
    await this.restoreRepo.update(restoreJobId, {
      previewResult: { ...previewResult, loading: id },
    });
    try {
      const loaded = await engine.loadIntoRestored(
        newAppId,
        {
          sourceAppId: ctx.sourceAppId,
          engineRef: ctx.artifact.engineRef,
          engineVersion: ctx.artifact.engineVersion,
          destination: ctx.dest,
          sameNames,
          leaveSign: true,
        },
        () => this.ledger.assertTurn(mine),
      );
      return { ...loaded, twice: again };
    } catch (err: any) {
      if (
        err instanceof OvertakenError ||
        err instanceof LoadNotSeenError ||
        again
      ) {
        throw err;
      }
      throw new NoDataError(err?.message ?? String(err));
    }
  }

  private async endedBeforeTarget(
    engine: ContinuousBackupEngine,
    install: CatalogInstallEntity,
  ): Promise<boolean> {
    const appId = install.applicationIds?.[0];
    if (!appId || !engine.endedBeforeTarget) return false;
    return engine.endedBeforeTarget(appId).catch(() => false);
  }

  private async restoreFailure(
    engine: ContinuousBackupEngine,
    install: CatalogInstallEntity,
  ): Promise<string | null> {
    const appId = install.applicationIds?.[0];
    if (!appId || !engine.restoreFailure) return null;
    return engine.restoreFailure(appId).catch(() => null);
  }

  private async waitForInstall(
    installId: string,
    look: (appId?: string) => Promise<unknown>,
  ): Promise<CatalogInstallEntity> {
    const deadline = Date.now() + INSTALL_POLL_TIMEOUT_MS;
    for (;;) {
      // One time that Flui could not look it up says nothing.
      const install = await this.installRepo
        .findOne({ where: { id: installId } })
        .catch(() => 'unanswered' as const);
      if (install !== 'unanswered') {
        if (!install || LEAVING.includes(install.status)) {
          throw new Error(DELETED);
        }
        if (
          install.status === CatalogInstallStatus.RUNNING ||
          install.status === CatalogInstallStatus.FAILED
        ) {
          return install;
        }
        await look(install.applicationIds?.[0]);
      }
      if (Date.now() > deadline) {
        throw new Error(
          `The new database was not created after ${INSTALL_POLL_TIMEOUT_MS / 60_000} minutes`,
        );
      }
      await pause(INSTALL_POLL_INTERVAL_MS);
    }
  }
}
