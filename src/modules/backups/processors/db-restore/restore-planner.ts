import { Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { RestoreJobRepository } from '../../repositories/restore-job.repository';
import { BackupArtifactRepository } from '../../repositories/backup-artifact.repository';
import { BackupDestinationRepository } from '../../repositories/backup-destination.repository';
import {
  ContinuousBackupEngine,
  StoredChanges,
} from '../../services/continuous-backup-engine.interface';
import { BackupEngineClass } from '../../enums/backup-engine-class.enum';
import { DbRestorePlan, planDbRestore } from '../../utils/db-restore-plan.util';
import { RestoreEntry } from '../../services/restore-entry.service';
import { restoredManifest } from '../../../catalog/utils/restored-manifest.util';
import { databaseIn } from '../../utils/restore-entry.util';
import {
  readableUtc,
  RestoreExpectation,
  whatToExpect,
} from '../../utils/restore-expectation.util';
import { resolveRestoreIdentities } from '../../utils/db-restore-identities.util';
import {
  assertRestoreAwareManifest,
  assertTargetWithinWindow,
  DbRestoreContext,
  describeDbRestorePlan,
  parseNewestArchived,
} from '../../utils/db-restore-checks.util';

type RepoInfo = Awaited<ReturnType<ContinuousBackupEngine['info']>>;

/** What a restore starts from: its backup, how far the changes go, and what the new database boots with. */
export class DbRestorePlanner {
  private readonly logger = new Logger('RunDbRestoreProcessor');

  constructor(
    private readonly appRepo: Repository<ApplicationEntity>,
    private readonly restoreRepo: RestoreJobRepository,
    private readonly artifactRepo: BackupArtifactRepository,
    private readonly destRepo: BackupDestinationRepository,
  ) {}

  async loadContext(restoreJobId: string): Promise<DbRestoreContext> {
    const restore = await this.restoreRepo.findById(restoreJobId);
    if (!restore) throw new Error(`RestoreJob ${restoreJobId} not found`);
    const artifact = await this.artifactRepo.findArtifact(restore.artifactId);
    if (!artifact) throw new Error('Artifact not found');
    if (artifact.engineClass !== BackupEngineClass.DATABASE) {
      throw new Error('Artifact is not a database-class backup');
    }
    const sourceAppId = artifact.manifestSummary?.applicationId as
      | string
      | undefined;
    if (!sourceAppId) {
      throw new Error('Artifact has no source applicationId');
    }
    // The source app may be gone entirely (uninstalled, or its whole cluster
    // lost) — that is the disaster-recovery case this restore exists for.
    // The S3 repo is the source of truth; the app row only improves checks.
    const sourceApp = await this.appRepo.findOne({
      where: { id: sourceAppId },
    });
    const dest = await this.destRepo.findById(restore.sourceDestinationId);
    if (!dest) throw new Error('Source destination missing');
    const newInstall = restore.targetSelector?.newInstall;
    if (!newInstall?.name || !newInstall?.clusterId) {
      throw new Error('targetSelector.newInstall { name, clusterId } required');
    }
    return {
      restoreJobId,
      restore,
      artifact,
      sourceAppId,
      sourceApp,
      dest,
      newInstall,
      summary: artifact.manifestSummary ?? {},
      requestedTarget: restore.recoveryTargetTime ?? null,
    };
  }

  async initialPlan(
    ctx: DbRestoreContext,
    engine: ContinuousBackupEngine,
  ): Promise<DbRestorePlan> {
    const info = await this.validateAgainstLiveRepo(
      engine,
      ctx.sourceAppId,
      ctx.requestedTarget,
      ctx.summary,
    );
    const newest = await this.artifactRepo.findLatestDbArtifactForApp(
      ctx.sourceAppId,
    );
    const stored = info ? null : await this.changesInStorage(ctx, engine);
    const target = ctx.requestedTarget;
    const nothingSaved = info ? !info.newestRecoverable : stored?.any === false;
    if (target && nothingSaved && !engine.replaysToEndWithoutTarget) {
      throw new Error(
        `No change made after the copy of ${readableUtc(ctx.artifact.createdAt)} was saved, so no later moment can be restored. ` +
          'Restore without a time to bring back that copy. Nothing was created.',
      );
    }
    // The storage has a clock of its own: when the last change was saved there
    // is told, but never decides that a moment is past everything.
    const newestArchived =
      parseNewestArchived(info?.newestRecoverable) ??
      (stored?.afterCopy === false ? stored.lastAt : null);
    const plan = planDbRestore({
      requestedTarget: target,
      artifactEngineRef: ctx.artifact.engineRef ?? null,
      artifactIsNewest: !newest || newest.id === ctx.artifact.id,
      newestArchived,
      noChangesArchived: nothingSaved || stored?.afterCopy === false,
      replaysToEndWithoutTarget: engine.replaysToEndWithoutTarget,
      now: new Date(),
    });
    // The replay stops where the changes end, without a word: with the
    // original gone, only a backup taken later proves they reach the moment.
    const proven = parseNewestArchived(
      newest?.manifestSummary?.newestRecoverable as string | undefined,
    );
    plan.mayHaveLess =
      !info &&
      !engine.replaysToEndWithoutTarget &&
      plan.mode === 'point-in-time' &&
      !(proven && target <= proven);
    if (!info) {
      plan.unasked = { savedUpTo: stored?.lastAt ?? null };
      if (target && stored?.lastAt && target >= stored.lastAt) {
        plan.savedUpTo = stored.lastAt;
      }
    }
    this.logger.log(
      `[run-db-restore] restoreJob=${ctx.restoreJobId} ${describeDbRestorePlan(plan)}`,
    );
    return plan;
  }

  /** When the newest copy there is was finished, with every change until then saved. */
  async lastCopyAt({ sourceAppId }: DbRestoreContext): Promise<Date | null> {
    const newest = await this.artifactRepo
      .findLatestDbArtifactForApp(sourceAppId)
      .catch(() => null);
    return newest?.createdAt ?? null;
  }

  /** Read from the storage itself, for a database that is not there to say it. */
  private async changesInStorage(
    ctx: DbRestoreContext,
    engine: ContinuousBackupEngine,
  ): Promise<StoredChanges | null> {
    if (!engine.changesInStorage || !ctx.artifact.engineRef) return null;
    try {
      return await engine.changesInStorage(
        ctx.sourceAppId,
        this.storedBase(ctx),
      );
    } catch (err: any) {
      this.logger.warn(
        `[run-db-restore] restoreJob=${ctx.restoreJobId}: storage not listed: ${err?.message}`,
      );
      return null;
    }
  }

  storedBase({ artifact, dest, summary }: DbRestoreContext) {
    return {
      destination: dest,
      generation: summary.generation as string | undefined,
      engineRef: artifact.engineRef,
      summary,
    };
  }

  restoreEnvBuilder(
    ctx: DbRestoreContext,
    engine: ContinuousBackupEngine,
    entry: RestoreEntry,
  ): (p: DbRestorePlan) => Record<string, string> {
    const identities = resolveRestoreIdentities(
      ctx.sourceApp,
      ctx.summary,
      ctx.sourceAppId,
    );
    // Boot as the source's role/db — they are the ones that exist in the
    // recovered data. The password is put right once the data is down. The
    // entry of an application names them itself, some after their install.
    const names =
      entry.sameNames || !engine.loadIntoRestored
        ? Object.fromEntries(
            Object.entries(engine.identityEnv(identities)).filter(
              ([name]) =>
                !entry.takes.component || entry.namedByInstall.includes(name),
            ),
          )
        : {};
    return (p) => ({
      ...engine.buildRestoreEnv(
        ctx.sourceAppId,
        ctx.dest,
        p.recoveryTargetTime,
        p.restoreSet,
        // From the artifact, not from the application's current policy: the
        // objects being restored were written into the generation that was
        // current when they were taken, and a database restored more than
        // once has more than one.
        ctx.summary.generation as string | undefined,
        ctx.summary,
      ),
      ...engine.besideOriginalEnv?.(),
      ...names,
    });
  }

  /**
   * What the entry leaves out is added to it, but whether its image knows how
   * to restore a PostgreSQL only the entry can say. A MariaDB is restored by
   * its companion, whatever the entry.
   */
  assertBootsFromBackup(
    engine: ContinuousBackupEngine,
    entry: RestoreEntry,
    env: Record<string, string>,
  ): void {
    if (engine.engine === 'mariadb' && entry.definition) return;
    const known = `${engine.restoreEnvPrefix}RESTORE`;
    const { [known]: _switch, ...added } = env;
    const manifest =
      entry.definition &&
      restoredManifest(
        entry.definition.manifest,
        { job: '', ...entry.takes },
        added,
      );
    assertRestoreAwareManifest(
      manifest && {
        manifest: { spec: databaseIn(manifest, entry.takes.component) },
      },
      {
        engine: engine.engine,
        catalogSlug: entry.slug,
        restoreEnvPrefix: engine.restoreEnvPrefix,
      },
      Object.keys(env),
    );
  }

  expectation(
    ctx: DbRestoreContext,
    engine: ContinuousBackupEngine,
    entry: RestoreEntry,
    plan: DbRestorePlan,
  ): RestoreExpectation {
    return whatToExpect({
      plan,
      copyAt: ctx.artifact.createdAt,
      exact: engine.pointInTime === false || !!engine.loadIntoRestored,
      requestedTarget: ctx.requestedTarget,
      entryWarning: entry.warning,
    });
  }

  /**
   * Re-validate the repo at run time when the source pod is reachable —
   * auto-expire may have pruned the window the artifact row points at. When it
   * is not (the DR case), skip: pgBackRest itself fails cleanly on a bad repo.
   */
  private async validateAgainstLiveRepo(
    engine: ContinuousBackupEngine,
    sourceAppId: string,
    effectiveTarget: Date | null,
    artifactSummary: Record<string, unknown>,
  ): Promise<RepoInfo | null> {
    let info: RepoInfo;
    try {
      info = await engine.info(sourceAppId, artifactSummary);
    } catch (err: any) {
      this.logger.warn(
        `[run-db-restore] source repo not verifiable via live pod (${err?.message}) — proceeding against S3 directly`,
      );
      return null;
    }
    if (info.backupCount === 0) {
      throw new Error(
        'This backup is no longer in its storage, and there is no other one of this database there. Nothing was created.',
      );
    }
    if (
      effectiveTarget &&
      !assertTargetWithinWindow(effectiveTarget, info.oldestRecoverable)
    ) {
      this.logger.log(
        `[run-db-restore] the ${engine.engine} repository reports its window as ` +
          `"${info.oldestRecoverable}", which is not an instant — the target ` +
          'is checked against the chosen backup instead',
      );
    }
    return info;
  }
}
