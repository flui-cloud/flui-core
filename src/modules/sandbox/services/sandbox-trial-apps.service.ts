import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { AppManagementService } from '../../applications/services/app-management.service';
import { SandboxReserveService } from './sandbox-reserve.service';
import { describeError } from '../../shared/utils/error.util';

/**
 * Stops and starts what a guest runs. One application refusing never holds back
 * the rest. What keeps data stops last and starts first, so an application
 * never runs without the database it reads.
 */
@Injectable()
export class SandboxTrialAppsService {
  private readonly logger = new Logger(SandboxTrialAppsService.name);

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly apps: AppManagementService,
    private readonly reserve: SandboxReserveService,
  ) {}

  async stopAll(userId: string | null): Promise<string[]> {
    const stopped: string[] = [];
    for (const app of dataLast(await this.appsOf(userId))) {
      if (app.status === ApplicationStatus.STOPPED) continue;
      try {
        await this.apps.stop(app.id);
        stopped.push(app.id);
      } catch (error) {
        this.logger.warn(`Could not stop ${app.id}: ${describeError(error)}`);
      }
    }
    return stopped;
  }

  /** Returns the ones that did not start. */
  async start(ids: string[]): Promise<string[]> {
    if (!ids?.length) return [];
    const known = await this.applications.find({
      where: { id: In(ids), deletedAt: IsNull() },
      select: { id: true, persistenceScope: true },
    });
    const failed: string[] = [];
    for (const { id } of dataFirst(known)) {
      try {
        await this.apps.start(id);
      } catch (error) {
        failed.push(id);
        this.logger.warn(
          `Could not start ${id} again: ${describeError(error)}`,
        );
      }
    }
    return failed;
  }

  private async appsOf(userId: string | null): Promise<ApplicationEntity[]> {
    if (!userId) return [];
    const area = await this.reserve.findActiveForUser(userId);
    if (!area) return [];
    return this.applications.find({
      where: {
        clusterId: area.clusterId,
        k8sNamespace: area.namespace,
        deletedAt: IsNull(),
      },
      select: { id: true, status: true, persistenceScope: true },
    });
  }
}

function dataLast<T extends Pick<ApplicationEntity, 'persistenceScope'>>(
  apps: T[],
): T[] {
  return [...apps].sort((a, b) => keepsData(a) - keepsData(b));
}

function dataFirst<T extends Pick<ApplicationEntity, 'persistenceScope'>>(
  apps: T[],
): T[] {
  return [...apps].sort((a, b) => keepsData(b) - keepsData(a));
}

function keepsData(app: Pick<ApplicationEntity, 'persistenceScope'>): number {
  return Number(app.persistenceScope === 'dedicated');
}
