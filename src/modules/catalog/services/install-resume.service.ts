import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import type { UnfinishedInstallDto } from '../dto/catalog-install-response.dto';
import { CatalogInstallEntity } from '../entities/catalog-install.entity';
import { CatalogAppType } from '../enums/catalog-app-type.enum';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import { canResume, finishesAlone } from '../utils/can-resume';
import { CatalogInstallRepository } from '../repositories/catalog-install.repository';
import { CatalogInstallerService } from './catalog-installer.service';

const COMPONENT_LABEL = 'flui.cloud/composed-component';

/** Null when it broke off for another reason, which its error message tells. */
export function unfinishedOf(
  install: CatalogInstallEntity,
): UnfinishedInstallDto | null {
  const { status, resume } = install;
  if (status !== CatalogInstallStatus.FAILED || !resume) return null;
  const { stoppedAt, step, reason } = resume;
  if (stoppedAt === 'step' && !step) return null;
  return { stoppedAt, step, reason, finishesAlone: finishesAlone(install) };
}

/** Finishes installs that stopped short: an image that took too long, or a last step that failed. */
@Injectable()
export class InstallResumeService {
  private readonly logger = new Logger(InstallResumeService.name);

  constructor(
    private readonly installs: CatalogInstallRepository,
    private readonly applications: ApplicationsRepository,
    private readonly installer: CatalogInstallerService,
  ) {}

  async resume(
    installId: string,
    userId?: string,
  ): Promise<CatalogInstallEntity> {
    const install = await this.installs.findById(installId);
    if (!install) throw new NotFoundException(`Install ${installId} not found`);
    if (!canResume(install)) {
      throw new ConflictException(
        install.status === CatalogInstallStatus.FAILED
          ? 'This install stopped too early to go on from where it was. Remove it and install the app again.'
          : 'This install has nothing left to finish.',
      );
    }
    const resume = install.resume && { ...install.resume, tries: 0 };
    if (!(await this.installer.queueAgain(install, resume ?? null, userId))) {
      throw new ConflictException('This install is already being finished.');
    }
    return (await this.installs.findById(installId)) ?? install;
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async resumeReady(): Promise<void> {
    for (const install of await this.installs.findStoppedShort()) {
      try {
        if (!(await this.isReady(install))) continue;
        const { resume } = install;
        await this.installer.queueAgain(
          install,
          { ...resume, tries: resume.tries + 1 },
          install.userId,
        );
      } catch (err) {
        this.logger.warn(
          `Install ${install.id} not taken up again: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /** An optional component that does not start is no reason to wait: the install goes on without it. */
  private async isReady(install: CatalogInstallEntity): Promise<boolean> {
    if (!finishesAlone(install)) return false;
    const spec = install.definition?.manifest?.spec;
    const optional = new Set(
      spec?.type === CatalogAppType.COMPOSED
        ? spec.components.filter((c) => c.when?.option).map((c) => c.name)
        : [],
    );
    const apps = (
      await this.applications.findByCatalogInstall(install.id)
    ).filter((app) => !optional.has(app.labels?.[COMPONENT_LABEL]));
    return (
      apps.length > 0 &&
      apps.every((app) => app.status === ApplicationStatus.RUNNING)
    );
  }
}
