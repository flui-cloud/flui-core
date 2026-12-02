import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThan, Not, Repository } from 'typeorm';
import { RELEASE } from '../../config/release.config';
import {
  ClusterEntity,
  ClusterStatus,
} from '../infrastructure/clusters/entities/cluster.entity';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { AlertEventEntity } from '../observability/entities/alert-event.entity';
import { PrometheusQueryService } from '../observability/services/prometheus-query.service';
import { AccessRequestEntity } from '../iam/entities/access-request.entity';
import { IamRoleBindingEntity } from '../iam/entities/iam-role-binding.entity';
import { UserEntity } from '../auth/entities/user.entity';
import { PlatformUpdatesService } from '../platform-updates/services/platform-updates.service';
import {
  StatusReport,
  buildStatusReport,
  reportText,
} from './status-report.core';

@Injectable()
export class StatusReportService {
  private readonly logger = new Logger(StatusReportService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(AlertEventEntity)
    private readonly alerts: Repository<AlertEventEntity>,
    @InjectRepository(AccessRequestEntity)
    private readonly requests: Repository<AccessRequestEntity>,
    @InjectRepository(IamRoleBindingEntity)
    private readonly bindings: Repository<IamRoleBindingEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
    private readonly metrics: PrometheusQueryService,
    private readonly updates: PlatformUpdatesService,
    private readonly config: ConfigService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  async report(now = new Date()): Promise<StatusReport> {
    const [
      clusters,
      firing,
      pendingRequests,
      temporaryGrants,
      rotation,
      status,
    ] = await Promise.all([
      this.clusters.find({
        where: { status: Not(ClusterStatus.DELETED) },
        relations: ['nodes'],
      }),
      this.alerts.find({
        where: { status: 'firing' },
        select: { alertname: true, severity: true },
      }),
      this.requests.count({ where: { status: 'pending' } }),
      this.bindings.count({ where: { expiresAt: MoreThan(now) } }),
      this.operations.findOne({
        where: {
          operationType: OperationType.ROTATE_SSH_CA,
          status: In([OperationStatus.PENDING, OperationStatus.IN_PROGRESS]),
        },
        order: { createdAt: 'DESC' },
      }),
      this.updates.getStatus().catch(() => null),
    ]);
    const [waitingReboot, updatesOff] = await Promise.all([
      this.countByCluster(
        'count by (cluster_id) (flui_node_reboot_required == 1)',
      ),
      this.countByCluster(
        'count by (cluster_id) (flui_node_security_updates_enabled == 0)',
      ),
    ]);
    return buildStatusReport({
      now,
      version: status?.installedVersion ?? RELEASE.version,
      availableVersion: status?.availableVersion ?? null,
      clusters: clusters.map((c) => ({
        id: c.id,
        name: c.name,
        status: String(c.status),
        nodes: c.nodes?.length ?? 0,
        securityUpdates: c.metadata?.securityUpdates === 'off' ? 'off' : 'on',
        maintenanceWindow: !!c.maintenanceWindow,
      })),
      waitingReboot,
      updatesOff,
      firing,
      pendingRequests,
      temporaryGrants,
      rotationPhase:
        (rotation?.metadata as { rotation?: { phase?: string } })?.rotation
          ?.phase ?? null,
    });
  }

  /** Every Monday morning, by default, the people who run the installation read where it stands. */
  @Cron(process.env.FLUI_STATUS_REPORT_CRON || '0 7 * * 1')
  async mailWeekly(): Promise<void> {
    try {
      const from = this.config.get<string>('MAIL_FROM');
      if (!from) return;
      const admins = await this.users.find({
        where: { isAdmin: true },
        select: { email: true },
      });
      const to = admins.map((u) => u.email).filter((e): e is string => !!e);
      if (to.length === 0) return;
      const report = await this.report();
      const { MailSendService } = await import(
        '../mail/services/mail-send.service'
      );
      const sender = this.moduleRef?.get(MailSendService, { strict: false });
      if (!sender) return;
      await sender.send({
        from: {
          email: from,
          name: this.config.get<string>('MAIL_FROM_NAME') ?? 'Flui',
        },
        to: to.map((email) => ({ email })),
        subject: 'Your Flui installation this week',
        text: `${reportText(report)}\n\nThe same report: flui env report.`,
        reference: `status-report:${report.generatedAt.slice(0, 10)}`,
      });
    } catch (error) {
      this.logger.warn(
        `Weekly status report not sent: ${(error as Error).message}`,
      );
    }
  }

  private async countByCluster(query: string): Promise<Record<string, number>> {
    const result = await this.metrics.queryInstant(query).catch(() => null);
    const out: Record<string, number> = {};
    for (const sample of result?.data?.result ?? []) {
      const id = sample.metric?.cluster_id;
      if (id) out[id] = Number.parseFloat(sample.value?.[1] ?? '0');
    }
    return out;
  }
}
