import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bull';
import { ConfigModule } from '@nestjs/config';

// Import shared modules
import { ServersModule } from '../servers/servers.module';
import { ProvidersModule } from 'src/modules/providers/providers.module';
import { AccessModule } from 'src/modules/access/access.module';
import { SharedInfrastructureModule } from '../shared/shared-infrastructure.module';
import { ManagementModule } from 'src/modules/management/management.module';
import { FirewallsModule } from '../firewalls/firewalls.module';
import { VNetsModule } from '../vnets/vnets.module';
import { VNetEntity } from '../vnets/entities/vnet.entity';
import { GrafanaModule } from 'src/modules/grafana/grafana.module';
import { ControlClusterModule } from '../control-cluster/control-cluster.module';
import { ImagesModule } from 'src/modules/images/images.module';
import { TerminalModule } from 'src/modules/terminal/terminal.module';
import { ObservabilityModule } from 'src/modules/observability/observability.module';
import { DnsModule } from 'src/modules/dns/dns.module';
import { BackupsModule } from 'src/modules/backups/backups.module';
import { ClusterRebuildService } from './services/cluster-rebuild.service';
import { ControlRestoreSourceService } from './services/control-restore-source.service';
import { ClusterRebuildProcessor } from './processors/cluster-rebuild.processor';
import { AppEndpointEntity } from 'src/modules/dns/entities/app-endpoint.entity';
import { CatalogInstallEntity } from 'src/modules/catalog/entities/catalog-install.entity';
import { BackupPolicyEntity } from 'src/modules/backups/entities/backup-policy.entity';
import { ClusterDnsZoneEntity } from 'src/modules/dns/entities/cluster-dns-zone.entity';
import { ApplicationsModule } from 'src/modules/applications/applications.module';

// Entities
import { ClusterEntity } from './entities/cluster.entity';
import { StackInstanceEntity } from '../../stacks/entities/stack-instance.entity';
import { InstanceReservationsService } from './services/instance-reservations.service';
import { ClusterNodeEntity } from './entities/cluster-node.entity';
import { NodeBillableIntervalEntity } from './entities/node-billable-interval.entity';
import { VolumeBillableIntervalEntity } from './entities/volume-billable-interval.entity';
import { InfrastructureOperationEntity } from '../servers/entities/infrastructure-operations.entity';
import { SSHKeyEntity } from 'src/modules/access/entities/ssh-key.entity';
import { VNetSubnetEntity } from '../vnets/entities/vnet-subnet.entity';

// Controllers
import { ClustersController } from './clusters.controller';

// Services
import { ClustersService } from './clusters.service';
import { ClusterValidationService } from './services/cluster-validation.service';
import { ClusterCreationService } from './services/cluster-creation.service';
import { HaCreationPlanService } from './services/ha-creation-plan.service';
import { HaServerJoinService } from './services/ha-server-join.service';
import { JoinHandOverService } from './services/join-hand-over.service';
import { EarlyWorkersService } from './services/early-workers.service';
import { ClusterDeletionService } from './services/cluster-deletion.service';
import { ClusterMapperService } from './services/cluster-mapper.service';
import { ClusterOperationsService } from './services/cluster-operations.service';
import { ClusterFirewallIntegrationService } from './services/cluster-firewall-integration.service';
import { ClusterOrchestrationService } from './services/cluster-orchestration.service';
import { NetworkingModule } from '../networking/networking.module';
import { TelemetryEndpointReconciler } from './services/telemetry-endpoint.reconciler';
import { TelemetryEndpointScheduler } from './schedulers/telemetry-endpoint.scheduler';
import { FluiAccessReconciler } from './services/flui-access.reconciler';
import { FluiAccessScheduler } from './schedulers/flui-access.scheduler';
import { SharedStorageExportReconciler } from './services/shared-storage-export.reconciler';
import { SharedStorageExportScheduler } from './schedulers/shared-storage-export.scheduler';
import { ClusterDnsSpreadScheduler } from './schedulers/cluster-dns-spread.scheduler';
import { SharedVolumeModeScheduler } from './schedulers/shared-volume-mode.scheduler';
import { SharedVolumeModeReconciler } from './services/shared-volume-mode.reconciler';
import { NodeTopologyScheduler } from './schedulers/node-topology.scheduler';
import { NodeTopologyReconciler } from './services/node-topology.reconciler';
import { FluiLocalDirectIoScheduler } from './schedulers/flui-local-direct-io.scheduler';
import { FluiLocalDirectIoReconciler } from './services/flui-local-direct-io.reconciler';
import { ClusterDnsSpreadReconciler } from './services/cluster-dns-spread.reconciler';
import { KubeconfigEndpointPromoter } from './services/kubeconfig-endpoint.promoter';
import { ApiServerFailoverService } from './services/api-server-failover.service';
import { ApiServerFailoverScheduler } from './schedulers/api-server-failover.scheduler';
import { KubeconfigEndpointScheduler } from './schedulers/kubeconfig-endpoint.scheduler';
import { AppsStayService } from './services/apps-stay.service';
import { ClusterAwakeService } from './services/cluster-awake.service';
import { ServerClosingService } from './services/server-closing.service';
import { ClusterPowerManagementService } from './services/cluster-power-management.service';
import { ClusterSshCleanupService } from './services/cluster-ssh-cleanup.service';
import { NodeAccessRecoveryService } from './services/node-access-recovery.service';
import { K3sScriptService } from './services/k3s-script.service';
import { ByosNodeJoinService } from './services/byos-node-join.service';
import { ByosMasterInstallService } from './services/byos-master-install.service';
import { ByosNodeRemovalService } from './services/byos-node-removal.service';
import { ByosVNetService } from './services/byos-vnet.service';
import { ClusterOwnNetworkService } from './services/cluster-own-network.service';
import { EncryptionModule } from 'src/modules/shared/encryption/encryption.module';
import { ClusterBillingService } from './services/cluster-billing.service';
import { BillingIntervalsService } from './services/billing-intervals.service';
import { OwnServerGiveBackService } from './services/own-server-give-back.service';
import { OwnServersController } from './own-servers.controller';
import { ClusterAutoscaleService } from './services/cluster-autoscale.service';
import { ClusterVNetService } from './services/cluster-vnet.service';
import { ClusterScalingService } from './services/cluster-scaling.service';
import { ClusterStorageUsageService } from './services/cluster-storage-usage.service';
import { NodeStorageQuotaService } from './services/node-storage-quota.service';
import { ClusterStorageService } from './services/cluster-storage.service';
import { OrphanedClaimsService } from './services/orphaned-claims.service';
import { ClusterOrphanedClaimsController } from './cluster-orphaned-claims.controller';
import { ClusterCapacityService } from './services/cluster-capacity.service';
import { ClusterNodeScalingService } from './services/cluster-node-scaling.service';
import { NodeResizeHaService } from './services/node-resize-ha.service';
import { OrphanVolumesService } from './services/orphan-volumes.service';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { InfrastructureOperationsModule } from '../operations/infrastructure-operations.module';

// Processors
import { ClusterQueueProcessor } from './processors/cluster-queue.processor';
import { AutoscaleActuationService } from './services/autoscale-actuation.service';
import { AutoscaleReconcilerRegistry } from './services/autoscale-reconciler.registry';
import { ClusterBoundsRegistry } from './services/cluster-bounds.registry';
import { ScalingGroupEntity } from '../scaling/entities/scaling-group.entity';
import { ScalingDecisionEntity } from '../scaling/entities/scaling-decision.entity';
import { NodePriceService } from './services/node-price.service';
import { NodeShapeBackfillService } from './services/node-shape-backfill.service';
import { UnschedulablePodsService } from './services/unschedulable-pods.service';
import { FleetHistoryService } from './services/fleet-history.service';
import { CostRatesService } from './services/cost-rates.service';
import { CostsService } from './services/costs.service';
import { CostRecordBackfillService } from './services/cost-record-backfill.service';
import { CostsController } from './costs.controller';
import { NodeLifeEventsService } from './services/node-life-events.service';
import { LostNodeOperationsService } from './services/lost-node-operations.service';
import { MasterEvacuationService } from './services/master-evacuation.service';
import { ScalingBellService } from './services/scaling-bell.service';
import { UserEntity } from '../../auth/entities/user.entity';
import { UserEventsModule } from '../../auth/gateway/user-events.module';
import { IamModule } from '../../iam/iam.module';

import { HaNodesController } from './ha-nodes.controller';
import { HaNodesService } from './services/ha-nodes.service';
import { NodeDisksService } from './services/node-disks.service';
import { NodeScaleProcessor } from './processors/node-scale.processor';
import { ClusterHaModule } from '../../cluster-ha/cluster-ha.module';
import { ReplicatedVolumesModule } from '../../replicated-volumes/replicated-volumes.module';

@Module({
  imports: [
    ClusterHaModule,
    ReplicatedVolumesModule,
    ConfigModule,
    // Both behind forwardRef: applications and backups already reach back
    // here, and a rebuild needs the deploy path and the artifacts at once.
    forwardRef(() => ApplicationsModule),
    forwardRef(() => BackupsModule),

    // Shared infrastructure modules
    ServersModule,
    ProvidersModule,
    NetworkingModule,
    AccessModule,
    SharedInfrastructureModule,
    ManagementModule,
    FirewallsModule,
    VNetsModule,
    GrafanaModule, // For GrafanaDatasourceService
    ImagesModule, // For ResourceProfilesService
    forwardRef(() => ControlClusterModule),
    TerminalModule, // For NativeSSHConnectionService (kubeconfig fetch)
    EncryptionModule,
    InfrastructureOperationsModule,
    ObservabilityModule,
    UserEventsModule,
    IamModule,
    forwardRef(() => DnsModule),

    // Cluster entities
    TypeOrmModule.forFeature([
      // Swept when a cluster is deleted: neither carries a foreign key, so
      // nothing removes them on its own.
      ScalingGroupEntity,
      ScalingDecisionEntity,
      ClusterEntity,
      ClusterNodeEntity,
      // A rebuild re-points these with the applications: an endpoint left on
      // the lost cluster names a cluster that no longer answers.
      AppEndpointEntity,
      NodeBillableIntervalEntity,
      VolumeBillableIntervalEntity,
      InfrastructureOperationEntity,
      // Re-pointed by a cluster rebuild: both name a cluster that must not stay
      // the lost one, or the install and its schedule keep addressing it.
      CatalogInstallEntity,
      BackupPolicyEntity,
      // Read when a rebuild re-files an endpoint under the destination's zone.
      ClusterDnsZoneEntity,
      SSHKeyEntity, // For SSH key cleanup service
      VNetSubnetEntity,
      VNetEntity,
      // Read-only access for node-lock check (no module dep on ApplicationsModule)
      ApplicationEntity,
      // Read by a rebuild to bring an attached building block back first.
      ApplicationServiceEntity,
      // The room promised to temporary instances and not taken yet.
      StackInstanceEntity,
      // Who hears the scaling bell: the instance's administrators.
      UserEntity,
    ]),

    // Shared queue for infrastructure operations
    BullModule.registerQueue({
      name: 'infrastructure',
    }),
  ],
  controllers: [
    ClustersController,
    ClusterOrphanedClaimsController,
    CostsController,
    HaNodesController,
    OwnServersController,
  ],
  providers: [
    HaNodesService,
    NodeScaleProcessor,
    NodeDisksService,
    NodeLifeEventsService,
    LostNodeOperationsService,
    MasterEvacuationService,
    ScalingBellService,
    ClusterRebuildService,
    ControlRestoreSourceService,
    ClusterRebuildProcessor,
    InstanceReservationsService,
    // Main orchestrator service
    ClustersService,

    // Modular services
    ClusterValidationService,
    ClusterCreationService,
    HaCreationPlanService,
    HaServerJoinService,
    JoinHandOverService,
    EarlyWorkersService,
    ClusterDeletionService,
    OwnServerGiveBackService,
    ClusterOperationsService,
    ClusterMapperService,
    ClusterFirewallIntegrationService,
    ClusterOrchestrationService,
    TelemetryEndpointReconciler,
    TelemetryEndpointScheduler,
    FluiAccessReconciler,
    FluiAccessScheduler,
    SharedStorageExportReconciler,
    SharedStorageExportScheduler,
    ClusterDnsSpreadReconciler,
    ClusterDnsSpreadScheduler,
    SharedVolumeModeReconciler,
    SharedVolumeModeScheduler,
    NodeTopologyReconciler,
    NodeTopologyScheduler,
    FluiLocalDirectIoReconciler,
    FluiLocalDirectIoScheduler,
    KubeconfigEndpointPromoter,
    ApiServerFailoverService,
    ApiServerFailoverScheduler,
    KubeconfigEndpointScheduler,
    ServerClosingService,
    AppsStayService,
    ClusterAwakeService,
    ClusterPowerManagementService,
    ClusterSshCleanupService,
    NodeAccessRecoveryService,
    ClusterBillingService,
    BillingIntervalsService,
    ClusterAutoscaleService,
    AutoscaleReconcilerRegistry,
    ClusterBoundsRegistry,
    AutoscaleActuationService,
    NodePriceService,
    NodeShapeBackfillService,
    UnschedulablePodsService,
    FleetHistoryService,
    CostRatesService,
    CostsService,
    CostRecordBackfillService,
    ClusterVNetService,
    ClusterScalingService,
    ClusterStorageService,
    ClusterStorageUsageService,
    NodeStorageQuotaService,
    OrphanedClaimsService,
    ClusterCapacityService,
    ClusterNodeScalingService,
    NodeResizeHaService,
    OrphanVolumesService,
    K3sScriptService,
    ByosNodeJoinService,
    ByosMasterInstallService,
    ByosNodeRemovalService,
    ByosVNetService,
    ClusterOwnNetworkService,

    // Queue processor
    ClusterQueueProcessor,
  ],
  exports: [
    ClustersService,
    InstanceReservationsService,
    ScalingBellService,
    // For the spaces that are told they have a storage ceiling: the guests' and
    // those of temporary instances.
    NodeStorageQuotaService,
    AutoscaleReconcilerRegistry,
    ClusterBoundsRegistry,
    // Exported for the scaling actuator, the one caller outside this module
    // allowed to add or remove a node without a person asking for it.
    ClusterScalingService,
    ClusterMapperService, // Export for use in ControlClusterModule
    ClusterBillingService, // Export for use in BackupsModule (BillingEstimatorService)
    BillingIntervalsService,
    NodePriceService,
    NodeShapeBackfillService,
  ],
})
export class ClustersModule {}
