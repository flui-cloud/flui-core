import { Module } from '@nestjs/common';
import { BackupJobEntity } from '../backups/entities/backup-job.entity';
import { BackupPolicyEntity } from '../backups/entities/backup-policy.entity';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { InfrastructureOperationEntity } from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { AlertEventEntity } from '../observability/entities/alert-event.entity';
import { EmailMuteEntity } from '../observability/emails/email-mute.entity';
import { PrometheusQueryService } from '../observability/services/prometheus-query.service';
import { AccessRequestEntity } from '../iam/entities/access-request.entity';
import { IamRoleBindingEntity } from '../iam/entities/iam-role-binding.entity';
import { UserEntity } from '../auth/entities/user.entity';
import { PlatformUpdatesModule } from '../platform-updates/platform-updates.module';
import { StatusReportController } from './status-report.controller';
import { StatusReportService } from './status-report.service';
import { StatusReportSenderService } from './status-report-sender.service';
import { StatusReportDestinationEntity } from './status-report-destination.entity';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { AuditModule } from '../audit/audit.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ClusterEntity,
      InfrastructureOperationEntity,
      AlertEventEntity,
      AccessRequestEntity,
      IamRoleBindingEntity,
      UserEntity,
      StatusReportDestinationEntity,
      BackupPolicyEntity,
      BackupJobEntity,
      EmailMuteEntity,
    ]),
    PlatformUpdatesModule,
    EncryptionModule,
    AuditModule,
  ],
  controllers: [StatusReportController],
  providers: [
    StatusReportService,
    StatusReportSenderService,
    PrometheusQueryService,
  ],
  exports: [StatusReportService],
})
export class StatusReportModule {}
