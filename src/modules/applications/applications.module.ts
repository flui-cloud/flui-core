import { ScheduledJobsImportService } from './services/scheduled-jobs-import.service';
import { ScheduledJobEntity } from './entities/scheduled-job.entity';
import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bull';
import { ImagesModule } from '../images/images.module';
import { RepositoriesModule } from '../repositories/repositories.module';
import { ApplicationEntity } from './entities/application.entity';
import { AppRevisionEntity } from './entities/app-revision.entity';
import { AppResourceEntity } from './entities/app-resource.entity';
import { InfrastructureOperationEntity } from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { StackEntity } from '../stacks/entities/stack.entity';
import { ProjectEntity } from '../projects/entities/project.entity';
import { IamModule } from '../iam/iam.module';
import { AuditModule } from '../audit/audit.module';
import { ApplicationAccessService } from './services/application-access.service';
import { AppAccessGuard } from './guards/app-access.guard';
import { RepositoryCredentialEntity } from '../repositories/entities/repository-credential.entity';
import { AppBuildEntity } from '../app-builds/entities/app-build.entity';
import { CatalogInstallEntity } from '../catalog/entities/catalog-install.entity';
import { SandboxTenantEntity } from '../sandbox/entities/sandbox-tenant.entity';
import { ReplicatedVolumesModule } from '../replicated-volumes/replicated-volumes.module';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { EgressModule } from '../infrastructure/egress/egress.module';
import { InstanceSpaceModule } from '../stacks/instance-space.module';
import { ClustersModule } from '../infrastructure/clusters/clusters.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { BuildAgentConfigModule } from '../app-builds/build-agent-config.module';
import { ImageRegistryModule } from '../image-registry/image-registry.module';
import { ApplicationsRepository } from './repositories/applications.repository';
import { AppRevisionsRepository } from './repositories/app-revisions.repository';
import { AppResourcesRepository } from './repositories/app-resources.repository';
import { ApplicationService } from './services/application.service';
import { ApplicationGroupingService } from './services/application-grouping.service';
import { ApplicationManifestGeneratorService } from './services/application-manifest-generator.service';
import { ApplicationMaterializerService } from './services/application-materializer.service';
import { ApplicationDeployService } from './services/application-deploy.service';
import { DeployConfigService } from './services/deploy-config.service';
import { ApplicationReconciliationService } from './services/application-reconciliation.service';
import { ApplicationReconciliationScheduler } from './schedulers/application-reconciliation.scheduler';
import { OpenDeletionsService } from './services/open-deletions.service';
import { LostOperationsService } from './services/lost-operations.service';
import { WorkloadNamespaceService } from './services/workload-namespace.service';
import { SystemAppCatalogService } from './services/system-app-catalog.service';
import { AppConfigService } from './services/app-config.service';
import { AppManagementService } from './services/app-management.service';
import { WorkloadWatchService } from './services/workload-watch.service';
import { WORKLOAD_WATCH } from '../action-cycle/commands/workload-watch';
import { ApplicationWorkflowService } from './services/application-workflow.service';
import { ApplicationBuildWatcherService } from './services/application-build-watcher.service';
import { ApplicationReleaseService } from './services/application-release.service';
import { RevisionRecordService } from './services/revision-record.service';
import { GhcrSecretRefreshService } from './services/ghcr-secret-refresh.service';
import { ApplicationVersionsService } from './services/application-versions.service';
import { ApplicationSourceDeployService } from './services/application-source-deploy.service';
import { RepoTreeReaderService } from './services/repo-tree-reader.service';
import { RepoFactsReaderService } from './services/repo-facts-reader.service';
import { VolumeSnapshotsService } from './services/volume-snapshots.service';
import { VolumeCopyLedgerService } from './services/volume-copy-ledger.service';
import { VolumeCopyPreflightService } from './services/volume-copy-preflight.service';
import { VolumePauseLeaseService } from './services/volume-pause-lease.service';
import { VolumePauseSweeperService } from './schedulers/volume-pause-sweeper.service';
import { PlatformApiSizingScheduler } from './schedulers/platform-api-sizing.scheduler';
import { BackupJobEntity } from '../backups/entities/backup-job.entity';
import { BackupDestinationEntity } from '../backups/entities/backup-destination.entity';
import { BackupDestinationRepository } from '../backups/repositories/backup-destination.repository';
import { BackupDestinationsService } from '../backups/services/backup-destinations.service';
import { KeptDestinationsService } from '../backups/services/kept-destinations.service';
import { PlaintextRetirementService } from '../backups/services/plaintext-retirement.service';
import { BackupArtifactEntity } from '../backups/entities/backup-artifact.entity';
import { BackupArtifactLocationEntity } from '../backups/entities/backup-artifact-location.entity';
import { BackupPolicyEntity } from '../backups/entities/backup-policy.entity';
import { SnapshotStorageCapabilityService } from './services/snapshot-storage-capability.service';
import { VolumeBackupsService } from './services/volume-backups.service';
import { VolumeBackupRestoreService } from './services/volume-backup-restore.service';
import { VolumeBackupLookupService } from './services/volume-backup-lookup.service';
import { VolumeKopiaSnapshotService } from './services/volume-kopia-snapshot.service';
import { VolumeBackupDestinationService } from './services/volume-backup-destination.service';
import { KopiaVolumeEngineService } from './services/kopia-volume-engine.service';
import { KopiaCliService } from '../backups/services/kopia-cli.service';
import { WaitingAppPlacementService } from './services/waiting-app-placement.service';
import { DedicatedPlacementService } from './services/dedicated-placement.service';
import { ApplicationDeployProcessor } from './processors/application-deploy.processor';
import { ApplicationTeardownService } from './processors/application-teardown.service';
import { ApplicationVolumeClaimsService } from './services/application-volume-claims.service';
import { AppAvailabilityService } from './services/app-availability.service';
import { AppEndpointEntity } from '../dns/entities/app-endpoint.entity';
import { ApplicationVolumeResizeService } from './services/application-volume-resize.service';
import {
  ApplicationBuildWatchProcessor,
  BUILD_WATCH_QUEUE,
} from './processors/application-build-watch.processor';
import {
  GhcrSecretRefreshProcessor,
  GHCR_SECRET_REFRESH_QUEUE,
} from './processors/ghcr-secret-refresh.processor';
import { ApplicationsController } from './controllers/applications.controller';
import { ApplicationReleasesController } from './controllers/application-releases.controller';
import { ApplicationSnapshotsController } from './controllers/application-snapshots.controller';
import { ShowcaseController } from './controllers/showcase.controller';
import { ShowcaseService } from './services/showcase.service';
import { VariablesController } from './controllers/variables.controller';
import { ScheduledJobsController } from './controllers/scheduled-jobs.controller';
import { ScheduledJobsService } from './services/scheduled-jobs.service';
import {
  ClusterGatewayController,
  GatewayController,
} from './controllers/gateway.controller';
import { GatewayService } from './services/gateway.service';
import { AppManagementController } from './controllers/app-management.controller';
import { ApplicationEventsGateway } from './gateway/application-events.gateway';
import { AppOperationRunner } from './services/app-operation-runner.service';
import { ScalingModule } from '../scaling/scaling.module';
import { ScalingModule as NodeScalingModule } from '../infrastructure/scaling/scaling.module';
import { AppResourcesConsequenceService } from './services/app-resources-consequence.service';
import { AppAutoscalingService } from './services/app-autoscaling.service';
import { DnsModule } from '../dns/dns.module';
import { WsAuthModule } from '../auth/ws-auth.module';
import { StorageModule } from '../storage/storage.module';
import { ProjectsModule } from '../projects/projects.module';
import { SandboxGateModule } from '../sandbox/gate/sandbox-slot-gate';
import { VolumeExportService } from '../providers/services/volume-export.service';
import { StatefulSetVolumeSwapService } from './services/statefulset-volume-swap.service';
import { SpareVolumesService } from './services/spare-volumes.service';
import { StackMembershipModule } from '../stacks/stack-membership.module';
import { FluiRegistryModule } from '../flui-registry/flui-registry.module';
import { ClusterFirewallEntity } from '../infrastructure/firewalls/entities/cluster-firewall.entity';
import { AppUdpPortsService } from './services/app-udp-ports.service';
import { BuildReportingService } from './services/build-reporting.service';
import { ApplicationPromotionController } from './controllers/application-promotion.controller';
import { ApplicationPromotionService } from './promotion/application-promotion.service';
import { ReleaseCandidateService } from './promotion/release-candidate.service';
import { ImageInspectionService } from './promotion/image-inspection.service';
import { BuildReportingController } from './controllers/build-reporting.controller';
import { SupersededBuildsController } from './controllers/superseded-builds.controller';
import { SupersededBuildsService } from './services/superseded-builds.service';
import { AppUdpPortsController } from './controllers/app-udp-ports.controller';

@Module({
  imports: [
    FluiRegistryModule,
    StackMembershipModule,
    ConfigModule,
    TypeOrmModule.forFeature([
      // The volume-copy ledger writes backup rows from this module; registering
      // the entities here keeps that a repository dependency rather than a
      // module one, so applications and backups stay independent.
      BackupDestinationEntity,
      BackupJobEntity,
      BackupArtifactEntity,
      BackupArtifactLocationEntity,
      BackupPolicyEntity,
      ApplicationEntity,
      AppRevisionEntity,
      AppResourceEntity,
      ScheduledJobEntity,
      InfrastructureOperationEntity,
      ClusterEntity,
      AppEndpointEntity,
      ProjectEntity,
      RepositoryCredentialEntity,
      AppBuildEntity,
      // Registered here for cascade cleanup only: when an Application owned
      // by a catalog install is deleted, the deploy processor also marks the
      // parent CatalogInstall row UNINSTALLED to keep the two in sync.
      // We bind the entity at TypeORM level (not via CatalogModule) to avoid
      // a circular module dependency.
      CatalogInstallEntity,
      StackEntity,
      // Bound at TypeORM level for the same reason: ApplicationAccessService
      // pins sandbox guests to their tenancy cluster.
      SandboxTenantEntity,
      ClusterFirewallEntity,
    ]),
    BullModule.registerQueue({ name: 'application-deploy' }),
    BullModule.registerQueue({ name: 'app-build' }),
    BullModule.registerQueue({ name: BUILD_WATCH_QUEUE }),
    BullModule.registerQueue({ name: GHCR_SECRET_REFRESH_QUEUE }),
    BullModule.registerQueue({ name: 'backup' }),
    SharedInfrastructureModule,
    ReplicatedVolumesModule,
    EgressModule,
    InstanceSpaceModule,
    EncryptionModule,
    ImagesModule,
    // forwardRef since RepositoriesModule now reaches back for the archive
    // reader and the cluster capacity the repository map needs.
    forwardRef(() => RepositoriesModule),
    BuildAgentConfigModule,
    forwardRef(() => ImageRegistryModule),
    forwardRef(() => ScalingModule),
    forwardRef(() => NodeScalingModule),
    forwardRef(() => DnsModule),
    forwardRef(() => ClustersModule),
    WsAuthModule,
    StorageModule,
    IamModule,
    AuditModule,
    ProjectsModule,
    SandboxGateModule,
  ],
  controllers: [
    // Before the routes of one application: its path would read as an id there.
    SupersededBuildsController,
    ApplicationsController,
    AppUdpPortsController,
    BuildReportingController,
    ApplicationReleasesController,
    ApplicationPromotionController,
    ApplicationSnapshotsController,
    VariablesController,
    AppManagementController,
    ScheduledJobsController,
    GatewayController,
    ClusterGatewayController,
    ShowcaseController,
  ],
  providers: [
    AppUdpPortsService,
    SupersededBuildsService,
    BuildReportingService,
    ShowcaseService,
    // IAM enforcement (resource-aware app access)
    ApplicationAccessService,
    AppAccessGuard,

    // Repositories
    ApplicationsRepository,
    AppRevisionsRepository,
    AppResourcesRepository,

    // Services
    ApplicationService,
    ApplicationGroupingService,
    ApplicationManifestGeneratorService,
    ApplicationMaterializerService,
    ApplicationDeployService,
    DeployConfigService,
    ApplicationReconciliationService,
    ApplicationReconciliationScheduler,
    LostOperationsService,
    OpenDeletionsService,
    WorkloadNamespaceService,
    SystemAppCatalogService,
    AppConfigService,
    ScheduledJobsService,
    ScheduledJobsImportService,
    GatewayService,
    AppManagementService,
    WorkloadWatchService,
    { provide: WORKLOAD_WATCH, useExisting: WorkloadWatchService },
    AppResourcesConsequenceService,
    AppAutoscalingService,
    ApplicationWorkflowService,
    ApplicationBuildWatcherService,
    ApplicationReleaseService,
    RevisionRecordService,
    ApplicationPromotionService,
    ReleaseCandidateService,
    ImageInspectionService,
    GhcrSecretRefreshService,
    ApplicationVersionsService,
    ApplicationSourceDeployService,
    // What lets a manifest be checked against the code it claims to build:
    // the tree reader fetches the commit, the facts reader surveys it, and
    // `allChecksFor` compares the two in the validation preview.
    RepoTreeReaderService,
    RepoFactsReaderService,
    VolumeSnapshotsService,
    VolumeCopyLedgerService,
    VolumeCopyPreflightService,
    VolumePauseLeaseService,
    VolumePauseSweeperService,
    PlatformApiSizingScheduler,
    SnapshotStorageCapabilityService,
    VolumeExportService,
    VolumeBackupsService,
    VolumeBackupDestinationService,
    VolumeKopiaSnapshotService,
    // Registered by class, like the ledger's entities: a volume copy to a
    // registered destination is encrypted with that destination's passphrase.
    BackupDestinationRepository,
    BackupDestinationsService,
    KeptDestinationsService,
    PlaintextRetirementService,
    KopiaVolumeEngineService,
    KopiaCliService,
    VolumeBackupRestoreService,
    VolumeBackupLookupService,
    StatefulSetVolumeSwapService,
    SpareVolumesService,
    DedicatedPlacementService,
    WaitingAppPlacementService,
    ApplicationEventsGateway,
    AppOperationRunner,

    // Processors
    ApplicationDeployProcessor,
    ApplicationTeardownService,
    AppAvailabilityService,
    ApplicationVolumeClaimsService,
    ApplicationVolumeResizeService,
    ApplicationBuildWatchProcessor,
    GhcrSecretRefreshProcessor,
  ],
  exports: [
    ImageInspectionService,
    AppUdpPortsService,
    // Re-exported so the guards that hang off this module's repositories can
    // ask IAM the same question the rest of the product asks it. The alternative
    // was a second, weaker authority derived beside the engine — which is
    // exactly the divergence that let a console answer differently from
    // `GET /applications/:id` about the same id.
    IamModule,
    ApplicationAccessService,
    WorkloadNamespaceService,
    ApplicationVolumeClaimsService,
    ApplicationVolumeResizeService,
    // The scheduled volume-copy engine runs this rather than reimplementing
    // the copy primitive beside it, so the ad-hoc and scheduled paths cannot
    // drift on the consistency gate they both go through.
    VolumeBackupsService,
    VolumeBackupRestoreService,
    KopiaVolumeEngineService,
    KopiaCliService,
    // Exported so controllers outside this module can mount it — the two
    // `applications/:applicationId/**` controllers in ScalingModule do.
    AppAccessGuard,
    AppConfigService,
    ApplicationService,
    ApplicationDeployService,
    ApplicationMaterializerService,
    ApplicationManifestGeneratorService,
    ApplicationSourceDeployService,
    ApplicationReconciliationService,
    ApplicationsRepository,
    AppRevisionsRepository,
    AppResourcesRepository,
    ApplicationEventsGateway,
    AppManagementService,
    AppResourcesConsequenceService,
    AppAutoscalingService,
    GhcrSecretRefreshService,
    ApplicationWorkflowService,
    ApplicationBuildWatcherService,
    ApplicationReleaseService,
    ImageInspectionService,
    RevisionRecordService,
    SystemAppCatalogService,
    PlatformApiSizingScheduler,
    DeployConfigService,
    DedicatedPlacementService,
    ScheduledJobsService,
    GatewayService,
    VolumePauseLeaseService,
  ],
})
export class ApplicationsModule {}
