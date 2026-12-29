import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ActionCycleModule } from '../action-cycle/action-cycle.module';
import { ApplicationsModule } from '../applications/applications.module';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { WsAuthModule } from '../auth/ws-auth.module';
import { ApiKeyEntity } from '../auth/entities/api-key.entity';
import { IamModule } from '../iam/iam.module';
import { InboxModule } from '../inbox/inbox.module';
import { BackupsModule } from '../backups/backups.module';
import { BackupDestinationEntity } from '../backups/entities/backup-destination.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { ClustersModule } from '../infrastructure/clusters/clusters.module';
import { EgressModule } from '../infrastructure/egress/egress.module';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { NodeMaintenanceModule } from '../node-maintenance/node-maintenance.module';
import { ProjectEntity } from '../projects/entities/project.entity';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { WorkspaceCopyEntity } from './entities/workspace-copy.entity';
import { WorkspaceJobRunEntity } from './entities/workspace-job-run.entity';
import { WorkspaceJobEntity } from './entities/workspace-job.entity';
import { WorkspaceProjectEntity } from './entities/workspace-project.entity';
import { WorkspaceUseEntity } from './entities/workspace-use.entity';
import { WorkspaceEntity } from './entities/workspace.entity';
import { WorkspaceChatGateway } from './workspace-chat.gateway';
import { WorkspaceChatService } from './workspace-chat.service';
import { WorkspaceCopiesService } from './workspace-copies.service';
import { WorkspaceJobsService } from './workspace-jobs.service';
import { WorkspaceKeyService } from './workspace-key.service';
import { WorkspaceLifecycleService } from './workspace-lifecycle.service';
import { WorkspaceNewsService } from './workspace-news.service';
import { WorkspaceOwnerService } from './workspace-owner.service';
import { WorkspaceRuntimeService } from './workspace-runtime.service';
import { WorkspaceScheduleService } from './workspace-schedule.service';
import { WorkspaceStorageService } from './workspace-storage.service';
import { WorkspaceTerminalGateway } from './workspace-terminal.gateway';
import { WorkspaceWatchService } from './workspace-watch.service';
import { WorkspacesController } from './workspaces.controller';
import { WorkspacesService } from './workspaces.service';

@Module({
  imports: [
    ActionCycleModule,
    ApplicationsModule,
    AuditModule,
    AuthModule,
    BackupsModule,
    ClustersModule,
    EgressModule,
    EncryptionModule,
    IamModule,
    InboxModule,
    NodeMaintenanceModule,
    SharedInfrastructureModule,
    WsAuthModule,
    TypeOrmModule.forFeature([
      WorkspaceEntity,
      WorkspaceProjectEntity,
      WorkspaceUseEntity,
      WorkspaceJobEntity,
      WorkspaceJobRunEntity,
      WorkspaceCopyEntity,
      BackupDestinationEntity,
      ApiKeyEntity,
      ClusterEntity,
      ProjectEntity,
    ]),
  ],
  controllers: [WorkspacesController],
  providers: [
    WorkspacesService,
    WorkspaceChatGateway,
    WorkspaceChatService,
    WorkspaceCopiesService,
    WorkspaceJobsService,
    WorkspaceKeyService,
    WorkspaceLifecycleService,
    WorkspaceNewsService,
    WorkspaceOwnerService,
    WorkspaceRuntimeService,
    WorkspaceScheduleService,
    WorkspaceStorageService,
    WorkspaceTerminalGateway,
    WorkspaceWatchService,
  ],
})
export class WorkspacesModule {}
