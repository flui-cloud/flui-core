import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, MoreThan, Not, Repository } from 'typeorm';
import { BackupJobEntity } from '../backups/entities/backup-job.entity';
import { BackupPolicyEntity } from '../backups/entities/backup-policy.entity';
import { BackupEngineClass } from '../backups/enums/backup-engine-class.enum';
import { BackupJobStatus } from '../backups/enums/backup-job.enum';
import { isPlatformBackupFresh } from '../backups/schedulers/master-heartbeat.scheduler';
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
import { USER_KIND, UserEntity } from '../auth/entities/user.entity';
import { PlatformUpdatesService } from '../platform-updates/services/platform-updates.service';
import {
  BackupLine,
  CertificateLine,
  StatusReport,
  VulnerabilityLine,
  buildStatusReport,
} from './status-report.core';
import { EmailMuteEntity } from '../observability/emails/email-mute.entity';
import { InboxBellService } from '../inbox/inbox-bell.service';
import {
  renderStatusReportMail,
  statusReportNews,
} from './status-report-mail.template';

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
    @Optional()
    @InjectRepository(BackupPolicyEntity)
    private readonly backupPolicies?: Repository<BackupPolicyEntity>,
    @Optional()
    @InjectRepository(BackupJobEntity)
    private readonly backupJobs?: Repository<BackupJobEntity>,
    @Optional()
    @InjectRepository(EmailMuteEntity)
    private readonly emailMutes?: Repository<EmailMuteEntity>,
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
    const [waitingReboot, updatesOff, vulnerabilities, certificates, backups] =
      await Promise.all([
        this.countByCluster(
          'count by (cluster_id) (flui_node_reboot_required == 1)',
        ),
        this.countByCluster(
          'count by (cluster_id) (flui_node_security_updates_enabled == 0)',
        ),
        this.vulnerabilities(now),
        this.certificates(),
        this.backups(now),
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
      vulnerabilities,
      certificates,
      backups,
    });
  }

  /** The exposure block of the security page, read as the installation, never as a person. */
  private async vulnerabilities(now: Date): Promise<VulnerabilityLine | null> {
    try {
      const { SecurityOverviewService } = await import(
        '../security/security-overview.service'
      );
      const security = this.moduleRef?.get(SecurityOverviewService, {
        strict: false,
      });
      if (!security) return null;
      const overview = await security.overview(
        '',
        { infrastructure: true, access: false, canRevoke: false },
        false,
        now,
      );
      const exposure = overview.exposure;
      if (!exposure) return null;
      return {
        state: exposure.state,
        findingsAt: exposure.findingsAt,
        exploited: exposure.exploited,
        criticalWithFix: exposure.criticalWithFix,
        notAssessed: exposure.notAssessed,
      };
    } catch (error) {
      this.logger.warn(
        `Vulnerabilities left out of the report: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async certificates(): Promise<CertificateLine | null> {
    const count = async (query: string): Promise<number | null> => {
      const result = await this.metrics.queryInstant(query).catch(() => null);
      if (!result) return null;
      return Number.parseFloat(result.data?.result?.[0]?.value?.[1] ?? '0');
    };
    const [within14, within3, notIssued] = await Promise.all([
      count('count(flui:certificate_seconds_left < 14 * 86400)'),
      count('count(flui:certificate_seconds_left < 3 * 86400)'),
      count(
        'count(max by (cluster_id, exported_namespace, name) (certmanager_certificate_ready_status{condition="False"}) == 1)',
      ),
    ]);
    if (within14 === null && within3 === null && notIssued === null) {
      return null;
    }
    return {
      endingWithin14Days: within14 ?? 0,
      endingWithin3Days: within3 ?? 0,
      notIssued: notIssued ?? 0,
    };
  }

  private async backups(now: Date): Promise<BackupLine | null> {
    if (!this.backupPolicies || !this.backupJobs) return null;
    try {
      const platform = await this.backupPolicies.find({
        where: { engineClass: BackupEngineClass.PLATFORM },
      });
      const ids = platform.map((p) => p.id);
      const [last, failedLast24h] = await Promise.all([
        ids.length
          ? this.backupJobs.findOne({
              where: { policyId: In(ids), status: BackupJobStatus.COMPLETED },
              order: { finishedAt: 'DESC' },
            })
          : null,
        this.backupJobs.count({
          where: {
            status: BackupJobStatus.FAILED,
            createdAt: MoreThan(new Date(now.getTime() - 86_400_000)),
          },
        }),
      ]);
      const lastAt = last?.finishedAt ?? null;
      return {
        platform: {
          configured: platform.length > 0,
          lastSuccessAt: lastAt ? new Date(lastAt).toISOString() : null,
          fresh: platform.some(
            (p) =>
              p.enabled && isPlatformBackupFresh(lastAt, p.cronSchedule, now),
          ),
        },
        failedLast24h,
      };
    } catch (error) {
      this.logger.warn(
        `Backups left out of the report: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /** Every Monday morning, by default, the people who run the installation read where it stands. */
  @Cron(process.env.FLUI_STATUS_REPORT_CRON || '0 7 * * 1')
  async tellWeekly(now = new Date()): Promise<void> {
    try {
      const admins = await this.users.find({
        where: { isAdmin: true, blockedAt: IsNull(), kind: USER_KIND.PERSON },
        select: { id: true, email: true },
      });
      if (admins.length === 0) return;
      const report = await this.report(now);
      const muted = await this.withoutReport();
      await Promise.all([
        this.ring(
          admins.map((u) => u.id),
          report,
          now,
        ),
        this.mail(
          admins.flatMap((u) => (u.email && !muted.has(u.id) ? [u.email] : [])),
          report,
        ),
      ]);
    } catch (error) {
      this.logger.warn(
        `Weekly status report not sent: ${(error as Error).message}`,
      );
    }
  }

  private async withoutReport(): Promise<Set<string>> {
    const rows = await this.emailMutes
      ?.find({ where: { topic: 'weekly-report' } })
      .catch(() => []);
    return new Set(rows?.map((row) => row.userId));
  }

  /** One item that each week's report renews: the day is its round, so a second copy of Flui adds nothing. */
  private async ring(
    userIds: string[],
    report: StatusReport,
    now: Date,
  ): Promise<void> {
    try {
      const bell = this.moduleRef?.get(InboxBellService, { strict: false });
      await bell?.ring(userIds, {
        ...statusReportNews(report),
        id: 'status-report',
        kind: 'fired',
        notice: true,
        startsAt: new Date(new Date(now).setUTCHours(0, 0, 0, 0)),
        link: '/monitor',
        about: 'weekly-report',
        needs: [],
      });
    } catch (error) {
      this.logger.warn(
        `Weekly status report not in the Inbox: ${(error as Error).message}`,
      );
    }
  }

  private async mail(to: string[], report: StatusReport): Promise<void> {
    try {
      const from = this.config.get<string>('MAIL_FROM');
      if (!from || to.length === 0) return;
      const mail = renderStatusReportMail(report, {
        dashboardUrl:
          this.config.get<string>('FRONTEND_URL') ??
          this.config.get<string>('DASHBOARD_URL') ??
          null,
      });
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
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        reference: `status-report:${report.generatedAt.slice(0, 10)}`,
      });
    } catch (error) {
      this.logger.warn(
        `Weekly status report not mailed: ${(error as Error).message}`,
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
