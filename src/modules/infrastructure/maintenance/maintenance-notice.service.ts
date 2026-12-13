import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThanOrEqual, Not, Repository } from 'typeorm';
import { ClusterEntity } from '../clusters/entities/cluster.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationCategory } from '../../applications/enums/application-category.enum';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { NodeMaintenanceService } from '../../node-maintenance/node-maintenance.service';
import { DeferredActionEntity } from './deferred-action.entity';
import { nextSlot } from './maintenance-window.core';
import {
  MaintenanceNotice,
  NOTICE_LEAD_MS,
  maintenanceNotice,
} from './maintenance-notice.core';

const RESTARTS_TTL_MS = 60_000;

export type MaintenanceNoticeWithApps = MaintenanceNotice & {
  apps: { id: string; name: string }[];
};

type PlannedRestarts = { reboots: string[]; softwareRestarts: string[] };

/**
 * Tells the people whose applications run on a cluster what its next window
 * will do to them. Read on every page of the dashboard, so the node readings
 * behind it are kept for a minute per cluster.
 */
@Injectable()
export class MaintenanceNoticeService {
  private readonly logger = new Logger(MaintenanceNoticeService.name);
  private readonly restarts = new Map<
    string,
    { at: number; value: Promise<PlannedRestarts> }
  >();

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(DeferredActionEntity)
    private readonly deferred: Repository<DeferredActionEntity>,
    private readonly access: ApplicationAccessService,
    private readonly nodes: NodeMaintenanceService,
  ) {}

  /** One notice per cluster that runs applications the caller may read. */
  async forCaller(
    user: AuthenticatedUser,
    now = new Date(),
  ): Promise<MaintenanceNoticeWithApps[]> {
    const clusters = (
      await this.clusters.find({ where: { maintenanceWindow: Not(IsNull()) } })
    ).filter((cluster) => this.soon(cluster, now));
    if (!clusters.length) return [];
    const apps = await this.applications.find({
      where: {
        clusterId: In(clusters.map((c) => c.id)),
        category: ApplicationCategory.USER,
      },
    });
    const readable = await this.access.filterReadable(user, apps);
    const notices: MaintenanceNoticeWithApps[] = [];
    for (const cluster of clusters) {
      const mine = readable.filter((app) => app.clusterId === cluster.id);
      if (!mine.length) continue;
      const notice = await this.noticeFor(cluster, mine, now);
      if (notice) notices.push(notice);
    }
    return notices;
  }

  /** The notice for one application's cluster, or null when its next window does nothing. */
  async forApp(
    appId: string,
    now = new Date(),
  ): Promise<MaintenanceNoticeWithApps | null> {
    const app = await this.applications.findOne({ where: { id: appId } });
    if (!app) return null;
    const cluster = await this.clusters.findOne({
      where: { id: app.clusterId },
    });
    if (!cluster || !this.soon(cluster, now)) return null;
    return this.noticeFor(cluster, [app], now);
  }

  private async noticeFor(
    cluster: ClusterEntity,
    apps: ApplicationEntity[],
    now: Date,
  ): Promise<MaintenanceNoticeWithApps | null> {
    const slot = nextSlot(cluster.maintenanceWindow!, now);
    if (!slot) return null;
    const [restarts, held] = await Promise.all([
      this.plannedRestarts(cluster),
      this.deferred.count({
        where: {
          applicationId: In(apps.map((a) => a.id)),
          status: 'pending',
          runAt: LessThanOrEqual(slot.end),
        },
      }),
    ]);
    const notice = maintenanceNotice({
      clusterId: cluster.id,
      window: cluster.maintenanceWindow,
      planned: {
        reboots: restarts.reboots.length,
        softwareRestarts: restarts.softwareRestarts.length,
        held,
      },
      now,
    });
    return notice
      ? { ...notice, apps: apps.map((a) => ({ id: a.id, name: a.name })) }
      : null;
  }

  private soon(cluster: ClusterEntity, now: Date): boolean {
    if (!cluster.maintenanceWindow?.slots?.length) return false;
    const slot = nextSlot(cluster.maintenanceWindow, now);
    return !!slot && slot.start.getTime() - now.getTime() <= NOTICE_LEAD_MS;
  }

  private plannedRestarts(cluster: ClusterEntity): Promise<PlannedRestarts> {
    const kept = this.restarts.get(cluster.id);
    if (kept && Date.now() - kept.at < RESTARTS_TTL_MS) return kept.value;
    const value = this.nodes.plannedRestarts(cluster).catch((error) => {
      this.logger.warn(
        `No node readings for the maintenance notice of ${cluster.name}: ${(error as Error).message}`,
      );
      return { reboots: [], softwareRestarts: [] };
    });
    this.restarts.set(cluster.id, { at: Date.now(), value });
    return value;
  }
}
