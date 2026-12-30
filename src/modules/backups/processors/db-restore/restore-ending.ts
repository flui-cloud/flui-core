import { Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
} from '../../../infrastructure/servers/entities/infrastructure-operations.entity';
import { CatalogInstallEntity } from '../../../catalog/entities/catalog-install.entity';
import { DbPoolerService } from '../../../catalog/services/db-pooler.service';
import { RestoreJobRepository } from '../../repositories/restore-job.repository';
import { RestoreJobStatus } from '../../enums/restore-job.enum';
import { saidOnce } from '../../utils/restore-expectation.util';
import {
  RunRestoreJobData,
  Turn,
  DELETED,
  sentence,
  firstStillThere,
  mayHoldKeys,
} from './restore-run';
import { DbRestoreLedger } from './restore-ledger';
import { DbRestoreInstalls } from './restore-installs';

const without = (text: string | undefined, part: string): string =>
  (text ?? '').replace(part, '').replace(/ {2,}/g, ' ').trim();

/** How a restore ends: with the data back, or closed with nothing of it left unsaid. */
export class DbRestoreEnding {
  private readonly logger = new Logger('RunDbRestoreProcessor');

  constructor(
    private readonly opRepo: Repository<InfrastructureOperationEntity>,
    private readonly installRepo: Repository<CatalogInstallEntity>,
    private readonly restoreRepo: RestoreJobRepository,
    private readonly ledger: DbRestoreLedger,
    private readonly installs: DbRestoreInstalls,
    private readonly poolers?: DbPoolerService,
  ) {}

  /**
   * The one way a restore that broke off ends. What it made is of no use, an
   * empty volume or half of the data, and holds the keys of the backups; one
   * whose data is there, or may be, is kept. Returns the error, or null when
   * there is none.
   */
  async close(
    mine: Turn,
    cause: string,
    noData = false,
  ): Promise<string | null> {
    await this.ledger.assertTurn(mine);
    const made = await this.installs.installsMade(mine.restoreJobId);
    const loaded = made.find((install) => this.installs.isLoaded(install));
    if (loaded) {
      await this.markLoaded(mine, loaded);
      await this.complete(mine, loaded, [
        `The data is back, but not every step after it was done: ${sentence(cause)}`,
        await this.installs.takeAccessBack(mine.restoreJobId, loaded),
      ]);
      return null;
    }
    const reason = (await this.installs.deletedMeanwhile(mine.restoreJobId))
      ? DELETED
      : cause;
    const doubtful: CatalogInstallEntity[] = [];
    for (const install of noData ? [] : made) {
      if (await this.installs.mayHaveData(mine, install))
        doubtful.push(install);
    }
    const said: string[] = [];
    if (doubtful.length) {
      await this.ledger.assertTurn(mine);
      for (const install of doubtful) {
        await this.installs.forgetKeys(install);
        said.push(mayHoldKeys(install.displayName));
      }
    } else {
      // Kept first: one that is taken up again from here only has to end.
      await this.ledger.assertTurn(mine);
      await this.restoreRepo.update(mine.restoreJobId, {
        errorMessage: reason,
      });
    }
    for (const install of made) {
      if (!doubtful.includes(install)) {
        said.push(
          (await this.installs.remove(mine, install))
            ? 'The new database it created is being removed.'
            : `The new database it created, "${install.displayName}", could not be removed: delete it, as it may hold the keys of the backup storage.`,
        );
      }
    }
    const message = made.length
      ? [sentence(reason), ...said].join(' ')
      : reason;
    await this.ledger.markFailed(mine, message);
    return message;
  }

  /** Removes nothing: it only frees the destination and names what is left. */
  async giveUp(data: RunRestoreJobData): Promise<void> {
    const mine = await this.ledger.takeTurn(data);
    if (!mine) return;
    const left = await this.installs.installsMade(mine.restoreJobId);
    const { previewResult } = await this.restoreRepo.findById(
      mine.restoreJobId,
    );
    const id = previewResult?.createdInstallId as string | undefined;
    if (
      id &&
      !left.some((i) => i.id === id) &&
      !(await this.installs.isDeleted(id))
    ) {
      left.push(await this.installRepo.findOne({ where: { id } }));
    }
    const said = left.map((install) =>
      this.installs.isLoaded(install)
        ? `The data is back in the new database "${install.displayName}", but its configuration may still hold the keys of the backup storage. Check its data, then keep it or delete it from Flui.`
        : mayHoldKeys(install.displayName),
    );
    for (const install of left) await this.installs.forgetKeys(install);
    await this.ledger.assertTurn(mine);
    await this.ledger.markFailed(
      mine,
      [
        'Flui tried many times to bring this restore to its end and could not.',
        ...said,
      ].join(' '),
    );
  }

  /** What there is to say of the data goes first: once it is marked, nobody reads it again. */
  async markLoaded(mine: Turn, install: CatalogInstallEntity): Promise<void> {
    if (install.restored?.loaded) return;
    const { restoreJobId } = mine;
    const restored = {
      ...(install.restored ?? { job: restoreJobId }),
      loaded: true,
    };
    await this.ledger.keepTrying(async () => {
      await this.ledger.assertTurn(mine);
      const { previewResult } = await this.restoreRepo.findById(restoreJobId);
      const warning = saidOnce(
        previewResult?.warning as string | undefined,
        this.installs.arrived.get(install.id),
      );
      if (warning) {
        await this.restoreRepo.update(restoreJobId, {
          previewResult: { ...previewResult, warning },
        });
      }
      await this.installRepo.update(install.id, { restored });
    });
    install.restored = restored;
    this.installs.arrived.delete(install.id);
  }

  /** From here the data is back, so nothing that goes wrong makes it a failure. */
  async finish(mine: Turn, install: CatalogInstallEntity): Promise<void> {
    const keysLeft = await this.installs.takeAccessBack(
      mine.restoreJobId,
      install,
    );
    // Only now is the restored database a primary: its catalog came back with
    // the source's pooler role and password, which the role set-up replaces.
    const pooler = await this.poolers
      ?.bringUp(install.applicationIds[0])
      .catch((err: any) => ({ routed: false, reason: `${err?.message}` }));
    await this.ledger.setStep(
      mine.operationId,
      OperationStep.RESTORE_POSTPROCESS,
      95,
    );
    await this.complete(mine, install, [
      keysLeft,
      pooler?.reason
        ? `The data is back, but the connection pooler of the new database was not set up: ${sentence(pooler.reason)}`
        : null,
    ]);
  }

  private complete(
    mine: Turn,
    install: CatalogInstallEntity,
    warnings: Array<string | null | undefined>,
  ): Promise<void> {
    return this.ledger.keepTrying(() =>
      this.writeCompleted(mine, install, warnings),
    );
  }

  private async writeCompleted(
    mine: Turn,
    install: CatalogInstallEntity,
    warnings: Array<string | null | undefined>,
  ): Promise<void> {
    const { restoreJobId, operationId } = mine;
    await this.ledger.assertTurn(mine);
    if (await this.installs.isDeleted(install.id)) throw new Error(DELETED);
    const left: string[] = [];
    const removed: string[] = [];
    for (const other of await this.installs.installsMade(restoreJobId)) {
      if (other.id === install.id) continue;
      const gone = await this.installs.remove(mine, other);
      (gone ? removed : left).push(firstStillThere(other.displayName));
    }
    const {
      loading: _loading,
      warning,
      ...told
    } = (await this.restoreRepo.findById(restoreJobId)).previewResult ?? {};
    const said = saidOnce(
      removed.reduce(
        (text, part) => without(text, part),
        warning as string | undefined,
      ),
      ...left,
      ...warnings,
    );
    await this.opRepo.update(operationId, {
      status: OperationStatus.COMPLETED,
      completedAt: new Date(),
      progress: 100,
    });
    await this.restoreRepo.update(restoreJobId, {
      status: RestoreJobStatus.COMPLETED,
      errorMessage: null,
      finishedAt: new Date(),
      previewResult: {
        ...told,
        createdInstallId: install.id,
        createdApplicationIds: install.applicationIds,
        ...(said ? { warning: said } : {}),
      },
    });
    this.logger.log(
      `[run-db-restore] Completed restoreJob=${restoreJobId} → install ${install.id}`,
    );
  }
}
