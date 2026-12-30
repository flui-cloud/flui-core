import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { InjectRepository } from '@nestjs/typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Queue } from 'bull';
import { Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationDeployService } from '../../applications/services/application-deploy.service';
import { AttachedServiceRemoval } from '../../applications/interfaces/attached-services.port';
import {
  installsTakenBy,
  limitedTo,
  stays,
  whyItStays,
} from '../../applications/utils/services-taken.util';
import { removalPassDelayMs } from '../../applications/utils/removal-pass';
import { describeError } from '../../shared/utils/error.util';
import { CatalogInstallRepository } from '../repositories/catalog-install.repository';
import { CatalogInstallEntity } from '../entities/catalog-install.entity';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import {
  CATALOG_INSTALL_QUEUE,
  CATALOG_UNINSTALL_JOB,
  CatalogInstallerService,
  CatalogUninstallJobData,
  UNINSTALL_JOB_OPTIONS,
} from './catalog-installer.service';
import { BlockUsageService } from './block-usage.service';

/** Quick passes before an uninstall that is only waiting says what it waits for. */
const EXPLAINS_FROM_PASS = 5;

/**
 * An uninstall, in short passes: ask everything to go, look at what is left,
 * come back. It is finished when no application and no dependency of the
 * install is left, so it survives a restart, a timeout and a server that is
 * away for a while.
 */
@Injectable()
export class CatalogUninstallService {
  private readonly logger = new Logger(CatalogUninstallService.name);

  constructor(
    private readonly installs: CatalogInstallRepository,
    private readonly applications: ApplicationsRepository,
    private readonly deployService: ApplicationDeployService,
    private readonly installer: CatalogInstallerService,
    private readonly blockUsage: BlockUsageService,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    @InjectQueue(CATALOG_INSTALL_QUEUE)
    private readonly queue: Queue,
  ) {}

  async pass(
    data: CatalogUninstallJobData,
    signOut: (install: CatalogInstallEntity) => Promise<void>,
  ): Promise<void> {
    const install = await this.installs.findById(data.installId);
    if (!install) {
      await this.close(data.operationId);
      return;
    }
    let refusals: string[];
    let left: string[];
    // What was found when a person confirmed: nothing else is removed with it.
    let confirmed: string[] = [];
    try {
      const pass = data.pass ?? 0;
      await this.operations.update(data.operationId, {
        status: OperationStatus.IN_PROGRESS,
        currentStep: pass
          ? OperationStep.CATALOG_UNINSTALL_DELETE_APPS
          : OperationStep.CATALOG_UNINSTALL_INIT,
        progress: pass ? 50 : 20,
        ...(pass ? {} : { startedAt: new Date() }),
      });
      confirmed = installsTakenBy(
        await this.operations.findOne({ where: { id: data.operationId } }),
      );
      refusals = await this.askToGo(install, confirmed);
      left = await this.whatIsLeft(install, confirmed);
    } catch (err) {
      this.logger.error(
        `Uninstall of ${install.id} not finished: ${describeError(err)}`,
      );
      refusals = [describeError(err)];
      left = [install.displayName];
    }
    if (left.length) {
      await this.stayOpen(data, install, left, refusals);
      return;
    }

    await signOut(install);
    await this.installs.update(install.id, {
      status: CatalogInstallStatus.UNINSTALLED,
      deletedAt: new Date(),
      errorMessage: null,
    });
    await this.recordLeft(data.operationId, install, confirmed);
    await this.close(data.operationId);
    this.logger.log(`Uninstall of ${install.id} finished`);
  }

  /**
   * Takes back what an install went on creating after it was removed. The
   * uninstall may be over already, so nothing else would. Its databases are
   * the ones this very installation was making, and nobody was told of them.
   */
  async clearLate(made: CatalogInstallEntity): Promise<void> {
    try {
      await this.askAppsToGo(made, await this.componentsOf(made));
      await this.askServicesToGo(made);
    } catch (err) {
      this.logger.error(
        `What install ${made.id} set up after its removal is still there: ${describeError(err)}`,
      );
    }
  }

  /** Takes up again every uninstall no job carries, of those this version started. */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async resumeAll(): Promise<void> {
    for (const install of await this.installs.findUninstalling()) {
      try {
        const { operation } = await this.installer.resumeUninstall(
          install,
          undefined,
          { periodic: true },
        );
        if (!operation) await this.installer.settleStoppedUninstall(install);
      } catch (err) {
        this.logger.warn(
          `Uninstall of ${install.id} not taken up: ${describeError(err)}`,
        );
      }
    }
  }

  /**
   * Repeatable: whatever is already going answers with the removal in
   * progress. The databases are asked only once no application is left.
   */
  private async askToGo(
    install: CatalogInstallEntity,
    confirmed: string[],
  ): Promise<string[]> {
    const components = await this.componentsOf(install);
    return components.length
      ? this.askAppsToGo(install, components, confirmed)
      : this.askServicesToGo(install, confirmed);
  }

  private async askAppsToGo(
    install: CatalogInstallEntity,
    components: ApplicationEntity[],
    confirmed?: string[],
  ): Promise<string[]> {
    const refusals: string[] = [];
    for (const app of components) {
      try {
        await this.deployService.deleteApplication(app.id, install.userId, {
          services: confirmed,
        });
      } catch (err) {
        refusals.push(`${app.name}: ${describeError(err)}`);
      }
    }
    return this.reported(install, refusals);
  }

  private async askServicesToGo(
    install: CatalogInstallEntity,
    confirmed?: string[],
  ): Promise<string[]> {
    const refusals: string[] = [];
    for (const service of await this.services(install, confirmed)) {
      if (stays(service)) continue;
      try {
        await this.installer.uninstall(
          service.catalogInstallId,
          install.userId,
        );
      } catch (err) {
        refusals.push(`${service.name}: ${describeError(err)}`);
      }
    }
    return this.reported(install, refusals);
  }

  private reported(
    install: CatalogInstallEntity,
    refusals: string[],
  ): string[] {
    if (refusals.length) {
      this.logger.warn(
        `Uninstall of ${install.id}: not accepted yet: ${refusals.join('; ')}`,
      );
    }
    return refusals;
  }

  private async whatIsLeft(
    install: CatalogInstallEntity,
    confirmed: string[],
  ): Promise<string[]> {
    return [
      ...(await this.componentsOf(install)).map((app) => app.name),
      ...(await this.services(install, confirmed))
        .filter((service) => !stays(service))
        .map((service) => service.name),
    ];
  }

  /** Who uses each is read again every time: the last reading is right before it is asked to go. */
  private async services(
    install: CatalogInstallEntity,
    confirmed?: string[],
  ): Promise<AttachedServiceRemoval[]> {
    const found = limitedTo(
      await this.blockUsage.dependenciesOf(install),
      confirmed,
    );
    return Promise.all(
      found.map(async (service) => {
        if (!stays(service) || !confirmed?.includes(service.catalogInstallId)) {
          return service;
        }
        // One already on its way out is waited for, whoever has started to use it.
        const row = await this.installs.findById(service.catalogInstallId);
        return row?.status === CatalogInstallStatus.UNINSTALLING
          ? { ...service, keptFor: [], unsure: [] }
          : service;
      }),
    );
  }

  private async recordLeft(
    operationId: string,
    install: CatalogInstallEntity,
    confirmed: string[],
  ): Promise<void> {
    const left = (await this.services(install, confirmed)).filter(stays);
    if (!left.length) return;
    const servicesLeft = left.map(whyItStays);
    this.logger.warn(`Uninstall of ${install.id}: ${servicesLeft.join(' ')}`);
    const operation = await this.operations.findOne({
      where: { id: operationId },
    });
    await this.operations.update(operationId, {
      metadata: { ...operation?.metadata, servicesLeft } as never,
    });
  }

  private async componentsOf(
    install: CatalogInstallEntity,
  ): Promise<ApplicationEntity[]> {
    const found = [
      ...(await this.applications.findByIdsLite(install.applicationIds ?? [])),
      ...(await this.applications.findByCatalogInstall(install.id)),
    ];
    return [...new Map(found.map((app) => [app.id, app])).values()];
  }

  private async stayOpen(
    data: CatalogUninstallJobData,
    install: CatalogInstallEntity,
    left: string[],
    refusals: string[],
  ): Promise<void> {
    const pass = data.pass ?? 0;
    const waiting =
      pass >= EXPLAINS_FROM_PASS
        ? `Waiting for ${left.join(', ')} to be removed. Flui keeps trying.`
        : null;
    const reason = refusals.length
      ? `Not removed yet. ${refusals.join('; ')}`
      : waiting;
    await this.operations.update(data.operationId, { errorMessage: reason });
    if (reason !== (install.errorMessage ?? null)) {
      await this.installs.update(install.id, { errorMessage: reason });
    }
    const delay = removalPassDelayMs(pass);
    if (delay === null) return;
    await this.queue.add(
      CATALOG_UNINSTALL_JOB,
      { ...data, pass: pass + 1 },
      { ...UNINSTALL_JOB_OPTIONS, delay },
    );
  }

  private async close(operationId: string): Promise<void> {
    await this.operations.update(operationId, {
      status: OperationStatus.COMPLETED,
      progress: 100,
      currentStep: OperationStep.CATALOG_UNINSTALL_FINALIZE,
      completedAt: new Date(),
      errorMessage: null,
    });
  }
}
