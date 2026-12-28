import { Logger } from '@nestjs/common';
import { In, IsNull, Not, Raw, Repository } from 'typeorm';
import { CatalogInstallerService } from '../../../catalog/services/catalog-installer.service';
import { CatalogInstallEntity } from '../../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../../catalog/enums/catalog-install-status.enum';
import { RestoreJobRepository } from '../../repositories/restore-job.repository';
import { BackupArtifactRepository } from '../../repositories/backup-artifact.repository';
import { ContinuousBackupEngineRegistry } from '../../services/continuous-backup-engine.registry';
import { RestoreJobEntity } from '../../entities/restore-job.entity';
import { RestoreAccessService } from '../../services/restore-access.service';
import { RestoreProgressService } from '../../services/restore-progress.service';
import { keysKept } from '../../utils/restore-keys.util';
import { Turn, DELETED, LEAVING, mayHoldKeys } from './restore-run';
import { DbRestoreLedger } from './restore-ledger';

/** What a restore boots a database with, whatever engine it is of. */
const KEY_PREFIXES = ['FLUI_PG_', 'FLUI_MARIADB_'];

/** What a restore made, whether it has the data, and how it is taken away. */
export class DbRestoreInstalls {
  private readonly logger = new Logger('RunDbRestoreProcessor');
  /** Whose data is back, while that is not written down yet, with what to say of it. */
  readonly arrived = new Map<string, string>();

  constructor(
    private readonly installRepo: Repository<CatalogInstallEntity>,
    private readonly restoreRepo: RestoreJobRepository,
    private readonly artifactRepo: BackupArtifactRepository,
    private readonly engines: ContinuousBackupEngineRegistry,
    private readonly installer: CatalogInstallerService,
    private readonly ledger: DbRestoreLedger,
    private readonly access?: RestoreAccessService,
    private readonly progress?: RestoreProgressService,
  ) {}

  isLoaded(install: CatalogInstallEntity): boolean {
    return !!install.restored?.loaded || this.arrived.has(install.id);
  }

  /** What this restore made and is not being removed, the last one first. */
  installsMade(jobId: string): Promise<CatalogInstallEntity[]> {
    return this.installRepo.find({
      where: {
        restored: Raw((column) => `${column} ->> 'job' = :jobId`, { jobId }),
        status: Not(In(LEAVING)),
        deletedAt: IsNull(),
      },
      order: { createdAt: 'DESC' },
    });
  }

  async standingInstall(jobId: string): Promise<CatalogInstallEntity | null> {
    const made = await this.installsMade(jobId);
    return made.find((i) => this.isLoaded(i)) ?? made[0] ?? null;
  }

  async isDeleted(installId: string): Promise<boolean> {
    const install = await this.installRepo.findOne({
      where: { id: installId },
    });
    return !install || !!install.deletedAt || LEAVING.includes(install.status);
  }

  /** Whether somebody deleted what this restore made: what it removes itself is taken off its row first. */
  async deletedMeanwhile(jobId: string): Promise<boolean> {
    const restore = await this.restoreRepo.findById(jobId);
    const id = restore?.previewResult?.createdInstallId as string | undefined;
    return !!id && this.isDeleted(id);
  }

  /**
   * For a restore that is taken up again and finds nothing of its own. Flui
   * 0.16.0 did not mark what it made, nor when the data was back: somebody may
   * be using it by now, so it is left where it is.
   */
  async assertNothingWasMade(restore: RestoreJobEntity): Promise<void> {
    const id = restore.previewResult?.createdInstallId as string | undefined;
    if (!id) return;
    if (await this.isDeleted(id)) throw new Error(DELETED);
    const left = await this.installRepo.findOne({ where: { id } });
    await this.forgetKeys(left);
    throw new Error(
      `Flui was updated while this restore was running, so it was stopped. ${mayHoldKeys(left.displayName)}`,
    );
  }

  /** False only when it is certain that the data is not there. */
  async mayHaveData(
    { restoreJobId }: Turn,
    install: CatalogInstallEntity,
  ): Promise<boolean> {
    const appId = install.applicationIds?.[0];
    if (!appId) return false;
    const { artifactId, previewResult } =
      await this.restoreRepo.findById(restoreJobId);
    const artifact = await this.artifactRepo.findArtifact(artifactId);
    if (this.engines.forEngine(artifact?.engine).loadIntoRestored) {
      return previewResult?.loading === install.id;
    }
    return this.progress
      ? this.progress
          .mayHaveData(appId, install.status === CatalogInstallStatus.RUNNING)
          .catch(() => true)
      : false;
  }

  /** The configuration alone: what it runs with goes when it starts again. */
  async forgetKeys({
    id,
    applicationIds,
  }: CatalogInstallEntity): Promise<void> {
    try {
      for (const prefix of KEY_PREFIXES) {
        await this.access?.forget(prefix, id, applicationIds ?? []);
      }
    } catch (err: any) {
      this.logger.warn(
        `[run-db-restore] keys of install ${id} not taken back: ${err?.message}`,
      );
    }
  }

  /**
   * A backup laid down as files is read with the keys of its storage, handed
   * to the new database for its first start; a dump is loaded by a job of its
   * own, which takes them away with it.
   */
  async takeAccessBack(
    restoreJobId: string,
    install: CatalogInstallEntity,
  ): Promise<string | null> {
    if (!this.access) return null;
    const apps = install.applicationIds ?? [];
    try {
      const { artifactId, userId } =
        await this.restoreRepo.findById(restoreJobId);
      const artifact = await this.artifactRepo.findArtifact(artifactId);
      const engine = this.engines.forEngine(artifact.engine);
      if (engine.loadIntoRestored) {
        await engine.forgetLoad?.(apps[0]).catch(() => undefined);
        return null;
      }
      await this.access.forget(engine.restoreEnvPrefix, install.id, apps);
      return await this.access.restart(engine.restoreEnvPrefix, apps, userId);
    } catch (err: any) {
      return keysKept(err?.message ?? String(err));
    }
  }

  async remove(
    mine: Turn,
    { id, applicationIds, userId }: CatalogInstallEntity,
  ): Promise<boolean> {
    await this.ledger.assertTurn(mine);
    const { restoreJobId } = mine;
    const { previewResult } = await this.restoreRepo.findById(restoreJobId);
    if (previewResult?.createdInstallId === id) {
      const { createdInstallId: _r, loading: _l, ...rest } = previewResult;
      await this.restoreRepo.update(restoreJobId, { previewResult: rest });
    }
    try {
      for (const prefix of KEY_PREFIXES) {
        await this.access?.forget(prefix, id, applicationIds ?? []);
      }
      await this.installer.uninstall(id, userId);
      return true;
    } catch (err: any) {
      this.logger.warn(
        `[run-db-restore] could not remove failed install ${id}: ${err?.message}`,
      );
      return false;
    }
  }
}
