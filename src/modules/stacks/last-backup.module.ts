import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApplicationsModule } from '../applications/applications.module';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApiKeyEntity } from '../auth/entities/api-key.entity';
import { UserEntity } from '../auth/entities/user.entity';
import { BackupsModule } from '../backups/backups.module';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { EgressModule } from '../infrastructure/egress/egress.module';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { InstanceJobsService } from './data/instance-jobs.service';
import { AskingPersonService } from './data/real/asking-person.service';
import { FreshBackupsService } from './data/real/fresh-backups.service';
import { ArchiveWayService } from './data/restored/archive-way.service';
import { RestoredDataService } from './data/restored/restored-data.service';
import { RestoredJobsService } from './data/restored/restored-jobs.service';
import { InstanceSpaceModule } from './instance-space.module';
import { LastBackupPlanService } from './last-backup/last-backup-plan.service';
import { LastBackupRequestsService } from './last-backup/last-backup-requests.service';
import { LastBackupWorkService } from './last-backup/last-backup-work.service';
import { ActingPersonService } from './previews/acting-person.service';
import { FINAL_BACKUP_PORT } from './removal/removal-scope';

/** Apart from StacksModule because the removal of an instance needs it too. */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      ApiKeyEntity,
      ApplicationEntity,
      ClusterEntity,
      UserEntity,
    ]),
    ApplicationsModule,
    BackupsModule,
    EgressModule,
    EncryptionModule,
    InstanceSpaceModule,
    SharedInfrastructureModule,
  ],
  providers: [
    ActingPersonService,
    ArchiveWayService,
    AskingPersonService,
    FreshBackupsService,
    InstanceJobsService,
    RestoredJobsService,
    RestoredDataService,
    LastBackupPlanService,
    LastBackupRequestsService,
    LastBackupWorkService,
    { provide: FINAL_BACKUP_PORT, useExisting: LastBackupWorkService },
  ],
  exports: [
    ActingPersonService,
    ArchiveWayService,
    AskingPersonService,
    FreshBackupsService,
    InstanceJobsService,
    RestoredDataService,
    LastBackupPlanService,
    LastBackupRequestsService,
    FINAL_BACKUP_PORT,
  ],
})
export class LastBackupModule {}
