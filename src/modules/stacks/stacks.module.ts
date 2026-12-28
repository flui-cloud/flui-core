import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bull';
import { ApplicationsModule } from '../applications/applications.module';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ScheduledJobEntity } from '../applications/entities/scheduled-job.entity';
import { ApplicationServiceEntity } from '../attached-services/entities/application-service.entity';
import { DnsModule } from '../dns/dns.module';
import { BackupsModule } from '../backups/backups.module';
import { CatalogModule } from '../catalog/catalog.module';
import { CatalogSecretGeneratorService } from '../catalog/services/catalog-secret-generator.service';
import { CatalogInstallEntity } from '../catalog/entities/catalog-install.entity';
import { FluiRegistryModule } from '../flui-registry/flui-registry.module';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { InfrastructureOperationEntity } from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { ClustersModule } from '../infrastructure/clusters/clusters.module';
import { ProjectEntity } from '../projects/entities/project.entity';
import { RepositoriesModule } from '../repositories/repositories.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { EgressModule } from '../infrastructure/egress/egress.module';
import { StacksController } from './controllers/stacks.controller';
import { StackClonesController } from './controllers/stack-clones.controller';
import { StackInstanceController } from './controllers/stack-instance.controller';
import { StackInstancesController } from './controllers/stack-instances.controller';
import { StackInstanceSettingsController } from './controllers/stack-instance-settings.controller';
import { StackInstanceDefaultsController } from './controllers/stack-instance-defaults.controller';
import { ApiKeyEntity } from '../auth/entities/api-key.entity';
import { UserEntity } from '../auth/entities/user.entity';
import { PreviewBuildsModule } from '../preview-builds/preview-builds.module';
import { StackPreviewsController } from './controllers/stack-previews.controller';
import { StackPullRequestEntity } from './entities/stack-pull-request.entity';
import { PreviewCommentsService } from './previews/preview-comments.service';
import { PreviewCopiesService } from './previews/preview-copies.service';
import { ForkPreviewsService } from './previews/fork-previews.service';
import { PreviewPlaceService } from './previews/preview-place.service';
import { StackForkPreviewsController } from './controllers/stack-fork-previews.controller';
import { PreviewRoundsService } from './previews/preview-rounds.service';
import { PreviewVersionsService } from './previews/preview-versions.service';
import { StackPreviewSettingsService } from './previews/stack-preview-settings.service';
import { StackPreviewsService } from './previews/stack-previews.service';
import { StackInstanceSettingsEntity } from './entities/stack-instance-settings.entity';
import { StackEntity } from './entities/stack.entity';
import { StackInstanceEntity } from './entities/stack-instance.entity';
import { CloneExecutorProcessor } from './executor/clone-executor.processor';
import { CloneAttemptsService } from './executor/clone-attempts.service';
import { CloneExecutorService } from './executor/clone-executor.service';
import { CloneMembersRemoval } from './executor/clone-members.removal';
import { CloneQueue, STACK_CLONES_QUEUE } from './executor/clone-queue.service';
import { CopyComponentsService } from './executor/copy-components.service';
import { CopyRowsService } from './executor/copy-rows.service';
import { InstanceAttemptsService } from './executor/instance-attempts.service';
import { InstanceEndingService } from './executor/instance-ending.service';
import { InstanceExecutorProcessor } from './executor/instance-executor.processor';
import { InstanceExecutorService } from './executor/instance-executor.service';
import {
  InstanceQueue,
  STACK_INSTANCES_QUEUE,
} from './executor/instance-queue.service';
import { InstanceRoundsService } from './executor/instance-rounds.service';
import { StackInstancesService } from './executor/stack-instances.service';
import { ComponentRepositoryService } from './data/component-repository.service';
import { DatabaseConsoleModule } from '../database-console/database-console.module';
import { BrokerSetupService } from './data/definitions/broker-setup.service';
import { DefinitionsService } from './data/definitions/definitions.service';
import { CloneFenceService } from './data/clone-fence.service';
import { InstanceDataService } from './data/instance-data.service';
import { InstancePauseService } from './data/instance-pause.service';
import { InstanceSchedulesService } from './data/instance-schedules.service';
import { InstanceSavesService } from './data/instance-saves.service';
import { InstanceVolumesService } from './data/instance-volumes.service';
import { RealDataCheckService } from './data/real/real-data-check.service';
import { BackupDataService } from './data/real/backup-data.service';
import { RealDataService } from './data/real/real-data.service';
import { StepPlansService } from './data/step-plans.service';
import { StepRunnerService } from './data/step-runner.service';
import { InstanceWorkRepository } from './repositories/instance-work.repository';
import { StackCloningRepository } from './repositories/stack-cloning.repository';
import { CloneAccessService } from './services/clone-access.service';
import { CopyImagesService } from './services/copy-images.service';
import { InstanceDiskService } from './services/instance-disk.service';
import { InstanceSettingsService } from './services/instance-settings.service';
import { StackInstanceAdmissionService } from './services/stack-instance-admission.service';
import { StackInstanceRequestsService } from './services/stack-instance-requests.service';
import { StackInstanceSettingsService } from './services/stack-instance-settings.service';
import { StackInstanceDefaultsService } from './services/stack-instance-defaults.service';
import { StackCatalogSourceService } from './services/stack-catalog-source.service';
import { StackCopyReader } from './services/stack-copy-reader.service';
import { StackCopyService } from './services/stack-copy.service';
import { StackClonesService } from './services/stack-clones.service';
import { StackLinksService } from './services/stack-links.service';
import { StackManifestService } from './services/stack-manifest.service';
import { StackRepositorySourceService } from './services/stack-repository-source.service';
import { StacksService } from './services/stacks.service';
import { AppEndpointEntity } from '../dns/entities/app-endpoint.entity';
import { ProvidersModule } from '../providers/providers.module';
import { InstanceAddressProbe } from './addresses/instance-address.probe';
import { InstanceAddressesService } from './addresses/instance-addresses.service';
import { InstancePlaceService } from './addresses/instance-place.service';
import { InstanceRoutesService } from './addresses/instance-routes.service';
import {
  INSTANCE_ADDRESSES_PORT,
  INSTANCE_REMOVAL_PORT,
} from './executor/instance-ports';
import { LastBackupModule } from './last-backup.module';
import { PreviewLeavingService } from './last-backup/preview-leaving.service';
import { InstanceRemovalModule } from './instance-removal.module';
import { InstanceRemovalService } from './removal/instance-removal.service';
import { InstanceSpaceModule } from './instance-space.module';
import { InstanceSleepRepository } from './sleep/instance-sleep.repository';
import { InstanceSleepRoundsService } from './sleep/instance-sleep-rounds.service';
import { InstanceSleepService } from './sleep/instance-sleep.service';
import { InstanceSleeperService } from './sleep/instance-sleeper.service';
import { InstanceVisitsService } from './sleep/instance-visits.service';
import { StackMembershipModule } from './stack-membership.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      StackEntity,
      StackInstanceEntity,
      StackInstanceSettingsEntity,
      StackPullRequestEntity,
      UserEntity,
      ApiKeyEntity,
      ApplicationEntity,
      ApplicationServiceEntity,
      ScheduledJobEntity,
      CatalogInstallEntity,
      ProjectEntity,
      ClusterEntity,
      InfrastructureOperationEntity,
      AppEndpointEntity,
    ]),
    BullModule.registerQueue(
      { name: STACK_INSTANCES_QUEUE },
      { name: STACK_CLONES_QUEUE },
    ),
    ApplicationsModule,
    ClustersModule,
    CatalogModule,
    DnsModule,
    FluiRegistryModule,
    SharedInfrastructureModule,
    RepositoriesModule,
    EncryptionModule,
    EgressModule,
    StackMembershipModule,
    InstanceSpaceModule,
    InstanceRemovalModule,
    LastBackupModule,
    ProvidersModule,
    PreviewBuildsModule,
    DatabaseConsoleModule,
    BackupsModule,
  ],
  controllers: [
    StacksController,
    StackClonesController,
    StackInstancesController,
    StackInstanceController,
    StackInstanceSettingsController,
    StackInstanceDefaultsController,
    StackPreviewsController,
    StackForkPreviewsController,
  ],
  providers: [
    StacksService,
    StackLinksService,
    StackManifestService,
    StackRepositorySourceService,
    StackCatalogSourceService,
    StackInstanceSettingsService,
    StackInstanceAdmissionService,
    InstanceDiskService,
    InstanceSettingsService,
    StackInstanceDefaultsService,
    CatalogSecretGeneratorService,
    StackCopyReader,
    StackCopyService,
    CopyImagesService,
    CloneAccessService,
    StackInstanceRequestsService,
    InstanceWorkRepository,
    InstanceAttemptsService,
    CopyRowsService,
    CopyComponentsService,
    ComponentRepositoryService,
    StepRunnerService,
    StepPlansService,
    InstancePauseService,
    InstanceSchedulesService,
    InstanceSavesService,
    InstanceVolumesService,
    RealDataCheckService,
    BackupDataService,
    RealDataService,
    BrokerSetupService,
    DefinitionsService,
    InstanceDataService,
    CloneFenceService,
    InstanceQueue,
    InstanceExecutorService,
    InstanceExecutorProcessor,
    InstanceEndingService,
    InstanceRoundsService,
    StackInstancesService,
    PreviewVersionsService,
    PreviewCopiesService,
    PreviewCommentsService,
    StackPreviewsService,
    StackPreviewSettingsService,
    PreviewPlaceService,
    ForkPreviewsService,
    PreviewRoundsService,
    InstanceSleepRepository,
    InstanceSleeperService,
    InstanceSleepService,
    PreviewLeavingService,
    InstanceSleepRoundsService,
    InstanceVisitsService,
    StackCloningRepository,
    StackClonesService,
    CloneMembersRemoval,
    CloneQueue,
    CloneAttemptsService,
    CloneExecutorService,
    CloneExecutorProcessor,
    InstanceAddressProbe,
    InstanceRoutesService,
    InstanceAddressesService,
    InstancePlaceService,
    { provide: INSTANCE_REMOVAL_PORT, useExisting: InstanceRemovalService },
    { provide: INSTANCE_ADDRESSES_PORT, useExisting: InstanceAddressesService },
  ],
  exports: [
    StackInstancesService,
    PreviewRoundsService,
    InstanceVisitsService,
    StacksService,
    StackInstanceAdmissionService,
    InstanceDiskService,
    InstanceSpaceModule,
    StackCopyService,
  ],
})
export class StacksModule {}
