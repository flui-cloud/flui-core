import { Processor, Process, InjectQueue } from '@nestjs/bull';
import { Logger, NotFoundException, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Job, Queue } from 'bull';
import { CrossProviderFirewallService } from '../../firewalls/services/cross-provider-firewall.service';
import {
  NodeAccessRecoveryService,
  RecoverNodeAccessJob,
} from '../services/node-access-recovery.service';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  CreateClusterJobData,
  DeleteClusterJobData,
  StopClusterJobData,
  StartClusterJobData,
} from '../clusters.service';
import { AttachClusterToVNetJobData } from '../services/cluster-vnet.service';
import {
  AddWorkerJobData,
  RemoveWorkerJobData,
} from '../services/cluster-scaling.service';
import { SubnetsService } from '../../vnets/services/subnets.service';
import { VNetsService } from '../../vnets/services/vnets.service';
import { HostCommandService } from 'src/modules/providers/core/host/host-command.service';
import {
  ClusterEntity,
  ClusterStatus,
  ClusterType,
  isControlClusterType,
} from '../entities/cluster.entity';
import { ClusterNodeEntity, NodeStatus } from '../entities/cluster-node.entity';
import {
  clusterDeletedMessage,
  type CloudServer,
  type LeftAtProvider,
} from '../utils/left-at-provider';
import { nodesCanJoin } from '../utils/nodes-can-join';
import { providerName } from '../utils/provider-name';
import { asSentence } from 'src/common/utils/as-sentence';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
  CreateClusterOperationMetadata,
} from '../../servers/entities/infrastructure-operations.entity';
import { ClusterOrchestrationService } from '../services/cluster-orchestration.service';
import { ClusterFirewallIntegrationService } from '../services/cluster-firewall-integration.service';
import { CapabilitiesProviderFactory } from 'src/modules/providers/core/factories/capabilities-provider.factory';
import { KubernetesService } from '../../shared/services/kubernetes.service';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { BillingIntervalsService } from '../services/billing-intervals.service';
import { ServersService } from '../../servers/services/servers.service';
import { CloudProvider } from 'src/modules/providers/enums/cloud-provider.enum';
import { ProviderFactory } from 'src/modules/providers';
import {
  calculateOperationProgressFromSaved,
  getStepConfigFromSaved,
} from '../../operations/helpers/operation-steps.helper';
import { ClusterDeletionService } from '../services/cluster-deletion.service';
import { ClusterPowerManagementService } from '../services/cluster-power-management.service';
import { ClusterSshCleanupService } from '../services/cluster-ssh-cleanup.service';
import {
  GivenBackServer,
  givenBackMessage,
  OwnServerGiveBackService,
} from '../services/own-server-give-back.service';
import { GrafanaDatasourceService } from 'src/modules/grafana/services/grafana-datasource.service';
import { GrafanaConfigService } from 'src/modules/grafana/services/grafana-config.service';
import { InfrastructureOperationsGateway } from '../../operations/gateway/infrastructure-operations.gateway';
import { ClusterDnsZoneService } from '../../../dns/services/cluster-dns-zone.service';
import { HostnameMode } from '../../../dns/enums/hostname-mode.enum';
import {
  InfrastructureOperationProgressDto,
  InfrastructureOperationCompletedDto,
  InfrastructureOperationFailedDto,
} from '../../operations/dto/infrastructure-operation-events.dto';

import { ReconciliationStatus } from '../../shared/enums/reconciliation-status.enum';
import { ApiServerSanService } from '../../networking/services/api-server-san.service';
import { NodeLifeEventsService } from '../services/node-life-events.service';
import { managementNetworkOn } from '../../networking/management-network.state';
import { WireGuardReconciliationScheduler } from '../../networking/schedulers/wireguard-reconciliation.scheduler';
import {
  joinControlHub,
  leaveControlHub,
  operationWarnings,
} from './control-hub-hooks';
import { removalPreflight } from './removal-preflight';
import { nodesThatStay } from '../utils/temporary-node';
import { MasterEvacuationService } from '../services/master-evacuation.service';
import { movesSentence } from '../../scaling/engine/drain.core';
import { retryHeldDelivery } from '../../../common/leadership/held-delivery';
import { HaCreationPlan } from '../utils/ha-creation-plan.core';
import {
  beingDestroyed,
  CreationCancelled,
  stopIfDestroyed,
} from '../utils/cluster-lifecycle.util';
import { InstallStopped } from '../utils/node-install.util';
import { ServerRefused } from '../../servers/utils/refused-server';

import {
  HaJoined,
  HaPurchase,
  HaServerJoinService,
} from '../services/ha-server-join.service';
import {
  EarlyPurchase,
  EarlyWorkersService,
} from '../services/early-workers.service';

function isSingleNodeCreation(
  workerCount: number,
  haPlan: HaCreationPlan | undefined,
): boolean {
  return workerCount === 0 && !haPlan;
}

/** cert-manager's webhooks register after the cluster reports ready. */
const ZONE_RECONCILE_ATTEMPTS = 5;
const ZONE_RECONCILE_DELAY_MS = 30_000;

const REMOVAL_HAND_ON_LIMIT = 5;
const NODE_UNKNOWN_TO_CLUSTER = 'NODE_UNKNOWN_TO_CLUSTER';

const CREATION_STOP_WAIT_MS = 30 * 60_000;
const CREATION_STOP_POLL_MS = 10_000;

@Processor('infrastructure')
export class ClusterQueueProcessor {
  private readonly logger = new Logger(ClusterQueueProcessor.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    @InjectRepository(ClusterNodeEntity)
    private readonly nodeRepository: Repository<ClusterNodeEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operationRepository: Repository<InfrastructureOperationEntity>,
    @InjectQueue('infrastructure') private readonly infrastructureQueue: Queue,
    private readonly orchestrationService: ClusterOrchestrationService,
    private readonly haServerJoin: HaServerJoinService,
    private readonly earlyWorkers: EarlyWorkersService,
    private readonly serversService: ServersService,
    private readonly clusterDeletionService: ClusterDeletionService,
    private readonly clusterPowerManagementService: ClusterPowerManagementService,
    private readonly clusterSshCleanupService: ClusterSshCleanupService,
    private readonly grafanaDatasourceService: GrafanaDatasourceService,
    private readonly grafanaConfigService: GrafanaConfigService,
    private readonly infraGateway: InfrastructureOperationsGateway,
    private readonly subnetsService: SubnetsService,
    private readonly vnetsService: VNetsService,
    private readonly clusterDnsZoneService: ClusterDnsZoneService,
    private readonly billingIntervals: BillingIntervalsService,
    private readonly providerFactory: ProviderFactory,
    private readonly kubernetesService: KubernetesService,
    private readonly encryptionService: EncryptionService,
    private readonly clusterFirewallIntegrationService: ClusterFirewallIntegrationService,
    private readonly capabilitiesFactory: CapabilitiesProviderFactory,
    private readonly apiServerSan: ApiServerSanService,
    private readonly hostCommand: HostCommandService,
    private readonly nodeEvents: NodeLifeEventsService,
    private readonly ownServerGiveBack: OwnServerGiveBackService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  private formatVolumeRef(
    volumeId: string,
    provider: string,
    region: string,
  ): string {
    if (provider !== 'scaleway') return volumeId;
    if (volumeId.includes(':')) return volumeId;
    const zone = /^[a-z]{2}-[a-z]{3}$/.test(region) ? `${region}-1` : region;
    return `${zone}:${volumeId}`;
  }

  private async cleanupSharedVolume(
    cluster: ClusterEntity,
    force: boolean,
  ): Promise<LeftAtProvider[]> {
    const rawId = cluster.sharedStorageVolumeId;
    if (!rawId) return [];
    const volumeId = this.formatVolumeRef(
      rawId,
      cluster.provider,
      cluster.region,
    );
    try {
      const provider = this.providerFactory.getProvider(
        cluster.provider as CloudProvider,
      );
      if (provider.volumesGoWithServer) return [];
      if (provider.detachVolume) {
        try {
          await provider.detachVolume(volumeId);
        } catch (err) {
          this.logger.warn(
            `Detach failed for volume ${volumeId}: ${(err as Error).message}`,
          );
        }
      }
      if (provider.deleteVolume) {
        await provider.deleteVolume(volumeId);
        this.logger.log(
          `✅ Deleted shared storage volume ${volumeId} for cluster ${cluster.id}`,
        );
      } else {
        this.logger.warn(
          `Provider ${cluster.provider} has no deleteVolume — volume ${volumeId} left at provider`,
        );
        return [{ kind: 'volume', name: volumeId }];
      }
      return [];
    } catch (err) {
      const msg = `Failed to delete shared storage volume ${volumeId}: ${(err as Error).message}`;
      if (force) {
        this.logger.warn(`${msg} (force mode, continuing)`);
        return [{ kind: 'volume', name: volumeId }];
      }
      this.logger.error(msg);
      throw new Error(msg);
    }
  }

  /**
   * A zone assigned while the cluster was still provisioning reconciled against
   * one with no kubeconfig, failed, and nothing retried: the dashboard wizard
   * assigns about 150ms after queueing the creation, and the cluster is ready
   * two and a half minutes later. Measured on both workload clusters.
   */
  private async reconcileZoneAssignments(
    cluster: ClusterEntity,
  ): Promise<void> {
    let assignments: { id: string }[];
    try {
      assignments = await this.clusterDnsZoneService.getZonesForCluster(
        cluster.id,
      );
    } catch (err) {
      this.logger.warn(
        `Could not list DNS zone assignments of cluster ${cluster.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    for (const assignment of assignments) {
      await this.reconcileUntilSettled(assignment.id, cluster.id);
    }
  }

  /**
   * A ready cluster is not a ready platform. Measured on workload-cluster-4:
   * ready at 2m19s, but cert-manager's DNS-01 webhook registered its APIService
   * later, so the first pass failed with "webhook not installed" and no issuer
   * was ever created — one retry twenty minutes later succeeded in 10 seconds.
   *
   * Bounded and local to the creation window: this is the component coming up,
   * not a cluster that is unwell. A cluster that is genuinely misconfigured
   * ends in ERROR with the reason, where it belongs.
   */
  private async reconcileUntilSettled(
    assignmentId: string,
    clusterId: string,
  ): Promise<void> {
    for (let attempt = 1; attempt <= ZONE_RECONCILE_ATTEMPTS; attempt++) {
      try {
        const settled =
          await this.clusterDnsZoneService.reconcileAssignment(assignmentId);
        if (settled.reconciliationStatus !== ReconciliationStatus.ERROR) {
          this.logger.log(
            `Reconciled DNS zone assignment ${assignmentId} now that cluster ${clusterId} is ready`,
          );
          return;
        }
        this.logger.warn(
          `DNS zone assignment ${assignmentId} not settled (attempt ${attempt}/${ZONE_RECONCILE_ATTEMPTS}): ${settled.errorMessage ?? 'no reason recorded'}`,
        );
      } catch (err) {
        this.logger.error(
          `Reconcile of DNS zone assignment ${assignmentId} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (attempt < ZONE_RECONCILE_ATTEMPTS) {
        await new Promise((resolve) =>
          setTimeout(resolve, ZONE_RECONCILE_DELAY_MS),
        );
      }
    }
  }

  private async bootstrapIpModeIssuers(cluster: ClusterEntity): Promise<void> {
    if (
      cluster.clusterType !== ClusterType.WORKLOAD ||
      cluster.endpointHostnameMode !== HostnameMode.IP
    ) {
      return;
    }
    const acmeEmail = process.env.ADMIN_EMAIL;
    if (!acmeEmail) {
      this.logger.warn(
        `Skipping HTTP ClusterIssuer bootstrap for cluster ${cluster.id}: ` +
          `ADMIN_EMAIL not set. Per-app TLS endpoints will fail until ` +
          `issuers are configured via POST /cluster-dns-zones/:id/issuer/http.`,
      );
      return;
    }
    try {
      await this.clusterDnsZoneService.bootstrapHttpIssuersForCluster(
        cluster.id,
        acmeEmail,
      );
      this.logger.log(
        `Bootstrapped HTTP ClusterIssuers for IP-mode cluster ${cluster.id}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Failed to bootstrap HTTP ClusterIssuers for cluster ${cluster.id}: ${message}`,
      );
    }
  }

  @Process('create-cluster')
  async handleCreateCluster(job: Job<CreateClusterJobData>): Promise<void> {
    const { operationId, clusterId } = job.data;
    this.logger.log(
      `Processing create cluster job: ${job.id} (cluster: ${clusterId})`,
    );

    let early: EarlyPurchase | null = null;
    let bought: { purchases: Promise<HaPurchase[]> } | null = null;
    try {
      // Load operation to get metadata and steps
      const operation = await this.operationRepository.findOne({
        where: { id: operationId },
      });

      if (!operation) {
        throw new Error(`Operation ${operationId} not found`);
      }

      // Nothing ever wrote a top-level metadata.workerCount; the real value
      // lives on the stored request DTO.
      const workerCount =
        (operation.metadata as CreateClusterOperationMetadata)?.clusterConfig
          ?.workerCount || 0;
      const haPlan = (operation.metadata as CreateClusterOperationMetadata)
        ?.haPlan;
      const isSingleNode = isSingleNodeCreation(workerCount, haPlan);

      // Updated: Use providerFirewallId (string) instead of providerFirewallIds (array)
      const providerFirewallId = (
        operation.metadata as CreateClusterOperationMetadata
      )?.providerFirewallId;

      const providerFirewallIds = providerFirewallId
        ? [providerFirewallId]
        : [];

      this.logger.log(
        `Creating cluster: 1 master + ${workerCount} workers (${isSingleNode ? 'single-node' : 'multi-node'})` +
          (providerFirewallIds.length > 0
            ? ` with firewall IDs: ${JSON.stringify(providerFirewallIds)}`
            : ' — NO firewall IDs (firewall may not have been created)'),
      );

      // Load cluster entity
      const cluster = await this.clusterRepository.findOne({
        where: { id: clusterId },
      });

      if (!cluster) {
        throw new Error(`Cluster ${clusterId} not found`);
      }

      // A retry of a creation whose cluster was destroyed meanwhile would buy
      // its servers again for a cluster nobody has.
      if (await this.resumeOrStop(cluster, operationId)) return;

      const totalSteps = isSingleNode ? 4 : 5;
      const startedAt = Date.now();

      // === STEP 0: INIT (5%) ===
      await this.updateOperationStep(operationId, 0, 100, {
        status: OperationStatus.IN_PROGRESS,
        message: 'Cluster creation initialized',
        clusterId,
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.CREATE_CLUSTER,
        resourceType: 'cluster',
        percentage: 5,
        currentStepIndex: 0,
        totalSteps,
        message: 'Cluster creation initialized',
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      // === STEP 1: CREATE MASTER (includes K3s wait) ===
      await this.updateOperationStep(operationId, 1, 0, {
        message: 'Creating master node and waiting for K3s',
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.CREATE_CLUSTER,
        resourceType: 'cluster',
        percentage: 5,
        currentStepIndex: 1,
        totalSteps,
        message: 'Creating master node and waiting for K3s...',
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      bought = await this.haServerJoin.startBuying(
        cluster,
        haPlan,
        operationId,
        providerFirewallIds,
      );
      early = haPlan
        ? null
        : await this.earlyWorkers.startBuying(
            cluster,
            workerCount,
            operationId,
            providerFirewallIds,
            () => this.stopIfDestroyed(clusterId),
          );
      const firewallBackend = this.capabilitiesFactory
        .getCapabilitiesService(cluster.provider as CloudProvider)
        .getStaticCapabilities().firewall.backend;
      const masterNode = await this.orchestrationService.createMasterNode(
        cluster,
        operationId,
        providerFirewallIds,
        haPlan?.first.zone,
        // A provider can take a minute or two to apply a new rule, and the wait
        // is over by the time K3s answers.
        () => {
          if (firewallBackend === 'managed-api') {
            void this.openFirewallNow(cluster);
          }
        },
      );
      const k3sReadyAt = new Date().toISOString();

      await this.updateOperationStep(operationId, 1, 100, {
        message: 'Master node created and K3s ready',
        masterIp: masterNode.ipAddress,
        masterNodeId: masterNode.id,
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.CREATE_CLUSTER,
        resourceType: 'cluster',
        percentage: isSingleNode ? 60 : 25,
        currentStepIndex: 1,
        totalSteps,
        message: 'Master node ready',
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      await this.stopIfDestroyed(clusterId);
      cluster.nodeCount = 1;
      await this.clusterRepository.save(cluster);

      // Host-nftables providers (OVH, BYOS) can't have their firewall
      // reconciled until a node exists to SSH into — cluster-creation.service
      // skips it up front for these and leaves the desired rules on the
      // operation for us to pick up now that the master is actually there.
      if (firewallBackend === 'host-nftables') {
        const desiredRules =
          (operation.metadata as CreateClusterOperationMetadata)
            .desiredFirewallRules ?? [];
        try {
          const providerFirewallId =
            await this.clusterFirewallIntegrationService.createAndReconcileFirewall(
              cluster,
              desiredRules,
            );
          operation.metadata = {
            ...operation.metadata,
            providerFirewallId,
          } as CreateClusterOperationMetadata;
          await this.operationRepository.save(operation);
          this.logger.log(
            `Deferred firewall reconciled for cluster ${clusterId}: ${providerFirewallId}`,
          );
        } catch (error) {
          this.logger.error(
            `Deferred firewall reconciliation failed for cluster ${clusterId}: ${error.message}`,
            error.stack,
          );
          throw error;
        }
      } else if (firewallBackend === 'managed-api') {
        await this.clusterFirewallIntegrationService.syncHostLayer(clusterId);
      }
      await this.openFirewallNow(cluster);

      // === STEP 2 (all topologies): KUBECONFIG ===
      await this.updateOperationStep(operationId, 2, 50, {
        message: 'Fetching kubeconfig from master node',
        masterIp: masterNode.ipAddress,
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.CREATE_CLUSTER,
        resourceType: 'cluster',
        percentage: isSingleNode ? 73 : 33,
        currentStepIndex: 2,
        totalSteps,
        message: 'Fetching kubeconfig...',
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      // kubeconfig was already fetched inside createMasterNode — just mark step complete
      await this.updateOperationStep(operationId, 2, 100, {
        message: 'Kubeconfig fetched and stored',
        kubeconfigStored: true,
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.CREATE_CLUSTER,
        resourceType: 'cluster',
        percentage: isSingleNode ? 90 : 55,
        currentStepIndex: 2,
        totalSteps,
        message: 'Kubeconfig stored',
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      if (isSingleNode) {
        // === SINGLE-NODE: STEP 3 = FINALIZE ===
        const completion = await this.completionOf(
          cluster,
          operationId,
          null,
          k3sReadyAt,
          { stepIndex: 3, ready: 'Single-node cluster ready' },
        );
        await this.updateOperationStep(operationId, 3, 50, {
          message: 'Finalizing single-node cluster',
        });

        await this.stopIfDestroyed(clusterId);
        cluster.status = ClusterStatus.READY;
        await this.clusterRepository.save(cluster);

        if (cluster.metadata?.vnetConfig?.vnetId) {
          await this.vnetsService.ensureClusterIdLabel(
            cluster.metadata.vnetConfig.vnetId,
            clusterId,
          );
        }

        await this.bootstrapIpModeIssuers(cluster);
        await this.reconcileZoneAssignments(cluster);

        // Post-creation hook: Register in Grafana if this is a workload cluster
        await this.registerClusterInGrafana(cluster);
        this.joinOverlayNow(cluster);

        await this.updateOperationStep(operationId, 3, 100, {
          status: OperationStatus.COMPLETED,
          ...completion,
          clusterName: cluster.name,
          masterIp: cluster.masterIpAddress,
          nodeCount: 1,
          completedAt: new Date().toISOString(),
        });
        this.infraGateway.emitCompleted(operationId, clusterId, {
          operationId,
          resourceId: clusterId,
          operationType: OperationType.CREATE_CLUSTER,
          resourceType: 'cluster',
          duration: Date.now() - startedAt,
          timestamp: new Date(),
        } as InfrastructureOperationCompletedDto);

        this.logger.log(
          `✅ Single-node cluster ${cluster.name} created successfully`,
        );
      } else {
        // === MULTI-NODE: STEP 3 = CREATE WORKERS ===
        await this.updateOperationStep(operationId, 3, 0, {
          message: `Creating ${workerCount} worker nodes`,
          targetWorkerCount: workerCount,
        });
        this.infraGateway.emitProgress(operationId, clusterId, {
          operationId,
          resourceId: clusterId,
          operationType: OperationType.CREATE_CLUSTER,
          resourceType: 'cluster',
          percentage: 55,
          currentStepIndex: 3,
          totalSteps,
          message: `Creating ${workerCount} worker node${workerCount > 1 ? 's' : ''}...`,
          timestamp: new Date(),
        } as InfrastructureOperationProgressDto);

        const initial = await this.createInitialNodes(
          cluster,
          workerCount,
          operationId,
          providerFirewallIds,
          { plan: haPlan, bought, early, k3sReadyAt },
        );
        await this.updateOperationStep(operationId, 3, 100, initial.stepResult);
        this.infraGateway.emitProgress(operationId, clusterId, {
          operationId,
          resourceId: clusterId,
          operationType: OperationType.CREATE_CLUSTER,
          resourceType: 'cluster',
          percentage: 90,
          currentStepIndex: 3,
          totalSteps,
          message: `All ${workerCount} worker node${workerCount > 1 ? 's' : ''} ready`,
          timestamp: new Date(),
        } as InfrastructureOperationProgressDto);

        await this.stopIfDestroyed(clusterId);
        cluster.nodeCount = initial.nodeCount;
        await this.clusterRepository.save(cluster);
        await this.clusterFirewallIntegrationService.syncHostLayer(clusterId);
        await this.openFirewallNow(cluster);
        const completion = await this.completionOf(
          cluster,
          operationId,
          initial.ha,
          k3sReadyAt,
        );

        // === MULTI-NODE: STEP 4 = FINALIZE ===
        await this.updateOperationStep(operationId, 4, 50, {
          message: 'Finalizing multi-node cluster',
        });

        await this.stopIfDestroyed(clusterId);
        cluster.status = ClusterStatus.READY;
        await this.clusterRepository.save(cluster);

        if (cluster.metadata?.vnetConfig?.vnetId) {
          await this.vnetsService.ensureClusterIdLabel(
            cluster.metadata.vnetConfig.vnetId,
            clusterId,
          );
        }

        await this.bootstrapIpModeIssuers(cluster);
        await this.reconcileZoneAssignments(cluster);

        // Post-creation hook: Register in Grafana if this is a workload cluster
        await this.registerClusterInGrafana(cluster);
        this.joinOverlayNow(cluster);

        // Master-protection: a control cluster created multi-node starts protected.
        await this.maybeProtectMasterOnScaleOut(cluster, 1, workerCount);

        await this.updateOperationStep(operationId, 4, 100, {
          status: OperationStatus.COMPLETED,
          ...completion,
          clusterName: cluster.name,
          masterIp: cluster.masterIpAddress,
          nodeCount: cluster.nodeCount,
          workerCount,
          completedAt: new Date().toISOString(),
        });
        this.infraGateway.emitCompleted(operationId, clusterId, {
          operationId,
          resourceId: clusterId,
          operationType: OperationType.CREATE_CLUSTER,
          resourceType: 'cluster',
          duration: Date.now() - startedAt,
          timestamp: new Date(),
        } as InfrastructureOperationCompletedDto);

        this.logger.log(
          `✅ Multi-node cluster ${cluster.name} created successfully with ${cluster.nodeCount} nodes`,
        );
      }
    } catch (error) {
      // Until these end, a deletion would miss servers and a retry would buy them twice.
      early?.stop();
      await Promise.allSettled([early?.settled, bought?.purchases]);
      if (error instanceof CreationCancelled) {
        this.logger.warn(`Creation of ${clusterId} stopped: ${error.message}`);
        await this.updateOperationStatus(
          operationId,
          OperationStatus.CANCELLED,
          { message: error.message },
        );
        return;
      }
      if (error instanceof InstallStopped || error instanceof ServerRefused) {
        await job.discard();
      } else if ((job.attemptsMade ?? 0) + 1 < (job.opts?.attempts ?? 1)) {
        this.logger.warn(
          `Creation of ${clusterId} is tried again: ${error.message}`,
        );
        await this.updateOperationStatus(
          operationId,
          OperationStatus.IN_PROGRESS,
          { message: `${asSentence(error.message)} Trying again...` },
        );
        throw error;
      }
      await this.recordCreationFailure(operationId, clusterId, error);
      throw error;
    }
  }

  /** The operation and the cluster say why the creation failed. */
  private async recordCreationFailure(
    operationId: string,
    clusterId: string,
    error: Error,
  ): Promise<void> {
    this.logger.error(
      `❌ Cluster creation failed for ${clusterId}: ${error.message}`,
      error.stack,
    );

    // Update operation as failed
    const failedOp = await this.operationRepository.findOne({
      where: { id: operationId },
    });
    if (failedOp) {
      failedOp.status = OperationStatus.FAILED;
      failedOp.errorMessage = error.message;
      failedOp.completedAt = new Date();
      failedOp.metadata = {
        ...failedOp.metadata,
        error: error.message,
        stack: error.stack,
        clusterId,
        failedAt: new Date().toISOString(),
      };
      await this.operationRepository.save(failedOp);
    }

    this.infraGateway.emitFailed(operationId, clusterId, {
      operationId,
      resourceId: clusterId,
      operationType: OperationType.CREATE_CLUSTER,
      resourceType: 'cluster',
      error: error.message,
      timestamp: new Date(),
    } as InfrastructureOperationFailedDto);

    // Update cluster status to error
    const errorCluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (errorCluster) {
      errorCluster.status = ClusterStatus.ERROR;
      errorCluster.metadata = {
        ...errorCluster.metadata,
        error: error.message,
        failedAt: new Date().toISOString(),
      };
      await this.clusterRepository.save(errorCluster);
    }
  }

  /**
   * Process delete cluster job
   */
  @Process('delete-cluster')
  async handleDeleteCluster(job: Job<DeleteClusterJobData>): Promise<void> {
    const { operationId, clusterId, force } = job.data;

    this.logger.log(
      `Processing delete cluster job for cluster ${clusterId}, operation ${operationId}`,
    );

    const startedAt = Date.now();

    try {
      // Update operation to IN_PROGRESS
      await this.updateOperationStatus(
        operationId,
        OperationStatus.IN_PROGRESS,
        {
          message: 'Starting cluster deletion...',
          progress: 0,
        },
      );
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.DELETE_CLUSTER,
        resourceType: 'cluster',
        percentage: 0,
        currentStepIndex: 0,
        totalSteps: 4,
        message: 'Starting cluster deletion...',
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      await this.waitForCreationToStop(clusterId);

      // Load cluster with nodes
      const cluster = await this.clusterRepository.findOne({
        where: { id: clusterId },
        relations: ['nodes'],
      });

      if (!cluster) {
        throw new Error(`Cluster ${clusterId} not found`);
      }

      this.logger.log(
        `Deleting cluster ${cluster.name} with ${cluster.nodes.length} nodes`,
      );

      const ownServers = cluster.provider === CloudProvider.BYOS;
      const startMessage = ownServers
        ? `Giving back ${cluster.nodes.length} server(s), the master last...`
        : `Deleting ${cluster.nodes.length} cluster nodes...`;
      await this.updateOperationStatus(
        operationId,
        OperationStatus.IN_PROGRESS,
        {
          message: startMessage,
          progress: 10,
        },
      );
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.DELETE_CLUSTER,
        resourceType: 'cluster',
        percentage: 10,
        currentStepIndex: 1,
        totalSteps: 4,
        message: startMessage,
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      const givenBack = ownServers
        ? await this.giveBackOwnServers(cluster, operationId, force)
        : undefined;
      const cloudServers: CloudServer[] = ownServers
        ? []
        : cluster.nodes
            .filter((node) => node.providerResourceId)
            .map((node) => ({
              name: node.serverName,
              id: node.providerResourceId,
            }));
      const left: LeftAtProvider[] = [];
      const deleteOperations = ownServers
        ? []
        : await this.deleteClusterNodes(cluster, force, cloudServers);

      // Check if there are any operations to wait for
      if (deleteOperations.length > 0) {
        await this.updateOperationStatus(
          operationId,
          OperationStatus.IN_PROGRESS,
          {
            message: 'All node deletions queued, waiting for completion...',
            progress: 50,
            deleteOperations: deleteOperations.map((op) => ({
              nodeId: op.nodeId,
              nodeName: op.nodeName,
              operationId: op.operationId,
            })),
          },
        );
        this.infraGateway.emitProgress(operationId, clusterId, {
          operationId,
          resourceId: clusterId,
          operationType: OperationType.DELETE_CLUSTER,
          resourceType: 'cluster',
          percentage: 50,
          currentStepIndex: 2,
          totalSteps: 4,
          message: 'All node deletions queued, waiting for completion...',
          timestamp: new Date(),
        } as InfrastructureOperationProgressDto);

        // Wait for all delete operations to complete
        await this.waitForAllDeletions(
          deleteOperations,
          operationId,
          600000,
          force,
        );

        this.infraGateway.emitProgress(operationId, clusterId, {
          operationId,
          resourceId: clusterId,
          operationType: OperationType.DELETE_CLUSTER,
          resourceType: 'cluster',
          percentage: 75,
          currentStepIndex: 2,
          totalSteps: 4,
          message: 'All nodes deleted, running cleanup...',
          timestamp: new Date(),
        } as InfrastructureOperationProgressDto);
      } else {
        // No operations to wait for (all nodes were DB-only or deleted in force mode)
        this.logger.log(
          'No provider resources to delete (all nodes were database-only or force deleted)',
        );

        await this.updateOperationStatus(
          operationId,
          OperationStatus.IN_PROGRESS,
          {
            message:
              'No provider resources to delete, proceeding to cleanup...',
            progress: 80,
          },
        );
        this.infraGateway.emitProgress(operationId, clusterId, {
          operationId,
          resourceId: clusterId,
          operationType: OperationType.DELETE_CLUSTER,
          resourceType: 'cluster',
          percentage: 80,
          currentStepIndex: 2,
          totalSteps: 4,
          message: 'No provider resources to delete, proceeding to cleanup...',
          timestamp: new Date(),
        } as InfrastructureOperationProgressDto);
      }

      await this.updateOperationStatus(
        operationId,
        OperationStatus.IN_PROGRESS,
        {
          message: 'All nodes deleted, cleaning up cluster record...',
          progress: 90,
        },
      );
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.DELETE_CLUSTER,
        resourceType: 'cluster',
        percentage: 90,
        currentStepIndex: 3,
        totalSteps: 4,
        message: 'All nodes deleted, cleaning up cluster record...',
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      // Reload cluster to get fresh node list (some might have been deleted during force mode)
      const clusterToDelete = await this.clusterRepository.findOne({
        where: { id: clusterId },
        relations: ['nodes'],
      });

      if (clusterToDelete) {
        if (force) {
          left.push(
            ...(await this.serversStillThere(
              cloudServers,
              cluster.provider as CloudProvider,
            )),
          );
        }

        // If force mode and nodes still exist, delete them from DB
        if (force && clusterToDelete.nodes.length > 0) {
          this.logger.warn(
            `Force mode: Deleting ${clusterToDelete.nodes.length} remaining nodes from database`,
          );
          for (const node of clusterToDelete.nodes) {
            try {
              await this.billingIntervals.closeNodeIntervals(node.id);
              await this.nodeRepository.remove(node);
            } catch (error) {
              this.logger.error(
                `Failed to remove node ${node.id} from DB: ${error.message}`,
              );
            }
          }
        }

        // Verify all servers are deleted from provider before removing firewalls
        if (!force) {
          this.logger.log(
            `Verifying servers deleted from provider before removing firewalls`,
          );
          try {
            await this.verifyServersDeleted(clusterToDelete, operationId);
          } catch (error) {
            this.logger.error(
              `Failed to verify servers deleted: ${error.message}`,
            );
            throw error; // Stop cluster deletion if verification fails
          }
        }

        if (clusterToDelete.sharedStorageVolumeId) {
          left.push(
            ...(await this.cleanupSharedVolume(clusterToDelete, force)),
          );
          await this.billingIntervals.closeVolumeIntervals(
            clusterToDelete.sharedStorageVolumeId,
          );
        }

        // Clean up SSH keys (bootstrap keys for cluster and nodes)
        this.logger.log(`Cleaning up SSH keys for cluster ${clusterId}`);
        await this.updateOperationStatus(
          operationId,
          OperationStatus.IN_PROGRESS,
          {
            message: 'Cleaning up SSH bootstrap keys...',
            progress: 85,
          },
        );

        try {
          const keysLeft =
            await this.clusterSshCleanupService.cleanupClusterSSHKeys(
              clusterId,
              force,
            );
          left.push(...(keysLeft ?? []));
          this.logger.log(`SSH keys cleaned up for cluster ${clusterId}`);
        } catch (error) {
          // Log error but don't fail cluster deletion
          this.logger.error(
            `Failed to cleanup SSH keys for cluster ${clusterId}: ${error.message}`,
            error.stack,
          );
          if (!force) {
            // In non-force mode, this is a critical error
            throw error;
          }
          this.logger.warn(
            'Force mode: Continuing cluster deletion despite SSH key cleanup failure',
          );
        }

        // Delete cluster firewall using new deletion service
        this.logger.log(`Deleting firewall for cluster ${clusterId}`);
        const firewallGone =
          await this.clusterDeletionService.cleanupClusterFirewall(
            clusterId,
            clusterToDelete.provider as CloudProvider,
            ownServers,
          );
        if (firewallGone === false && !ownServers) {
          left.push({ kind: 'firewall', name: `of ${clusterToDelete.name}` });
        }
        // Delete DNS records tagged with this cluster's ID
        await this.clusterDeletionService.cleanupClusterDnsRecords(clusterId);

        await this.clusterDeletionService.cleanupClusterScalingGroups(
          clusterId,
        );

        await this.markClusterDeleted(clusterId);

        // Last: of two clusters on one network deleted together, the second
        // to get here finds the other already gone.
        const networkLeft =
          await this.clusterDeletionService.cleanupClusterNetwork(
            clusterToDelete,
          );
        if (networkLeft) left.push({ kind: 'network', name: networkLeft });
      }

      // Mark operation as completed
      await this.updateOperationStatus(operationId, OperationStatus.COMPLETED, {
        message: givenBack
          ? givenBackMessage(givenBack)
          : clusterDeletedMessage(cluster.provider, left),
        progress: 100,
        deletedAt: new Date().toISOString(),
        forcedDeletion: force,
        ...(left.length > 0 ? { leftAtProvider: left } : {}),
        ...(givenBack ? { givenBack } : {}),
      });
      this.infraGateway.emitCompleted(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.DELETE_CLUSTER,
        resourceType: 'cluster',
        duration: Date.now() - startedAt,
        timestamp: new Date(),
      } as InfrastructureOperationCompletedDto);

      this.logger.log(`Cluster ${cluster.name} deleted successfully`);
    } catch (error) {
      this.logger.error(
        `Failed to delete cluster ${clusterId}:`,
        error.stack || error.message,
      );

      if ((job.attemptsMade ?? 0) + 1 < (job.opts?.attempts ?? 1)) {
        await this.updateOperationStatus(
          operationId,
          OperationStatus.IN_PROGRESS,
          {
            message: `${asSentence(error.message)} Trying again...`,
            progress: 10,
          },
        );
        throw error;
      }

      // Update operation status to failed
      await this.updateOperationStatus(operationId, OperationStatus.FAILED, {
        message: `Cluster deletion failed: ${error.message}`,
        error: error.message,
        failedAt: new Date().toISOString(),
      });
      this.infraGateway.emitFailed(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.DELETE_CLUSTER,
        resourceType: 'cluster',
        error: error.message,
        timestamp: new Date(),
      } as InfrastructureOperationFailedDto);

      // Update cluster status to DELETION_FAILED (allows retry)
      const cluster = await this.clusterRepository.findOne({
        where: { id: clusterId },
      });
      if (cluster) {
        cluster.status = ClusterStatus.DELETION_FAILED;
        cluster.metadata = {
          ...cluster.metadata,
          deletionError: error.message,
          deletionFailedAt: new Date().toISOString(),
        };
        await this.clusterRepository.save(cluster);
      }

      throw error;
    }
  }

  /**
   * The servers are gone by now, so nothing of the cluster is billed from this
   * moment. Node rows are removed rather than left `deleting`: removal is the
   * only end a node has. `update`, not `save`, because `nodes` cascades and a
   * save would write back the rows just removed.
   */
  private async markClusterDeleted(clusterId: string): Promise<void> {
    const deletedAt = new Date();
    await this.billingIntervals.closeClusterIntervals(clusterId, deletedAt);
    try {
      await this.nodeRepository.delete({ clusterId });
    } catch (error) {
      this.logger.error(
        `Failed to remove the node records of deleted cluster ${clusterId}: ${error.message}`,
      );
    }
    await this.clusterRepository.update(clusterId, {
      status: ClusterStatus.DELETED,
      deletedAt,
    });
  }

  private async giveBackOwnServers(
    cluster: ClusterEntity,
    operationId: string,
    force: boolean,
  ): Promise<GivenBackServer[]> {
    const sofar: GivenBackServer[] = [];
    return this.ownServerGiveBack.giveBack(cluster, {
      force,
      onServer: async (server, done, total) => {
        sofar.push(server);
        const progress = 10 + Math.round((60 * done) / total);
        const message = `${server.name}: ${givenBackWords(server)} (${done} of ${total})`;
        await this.updateOperationStatus(
          operationId,
          OperationStatus.IN_PROGRESS,
          { message, progress, givenBack: [...sofar] },
        );
        this.infraGateway.emitProgress(operationId, cluster.id, {
          operationId,
          resourceId: cluster.id,
          operationType: OperationType.DELETE_CLUSTER,
          resourceType: 'cluster',
          percentage: progress,
          currentStepIndex: 1,
          totalSteps: 4,
          message,
          timestamp: new Date(),
        } as InfrastructureOperationProgressDto);
      },
    });
  }

  /**
   * Delete all cluster nodes in parallel
   */
  private async deleteClusterNodes(
    cluster: ClusterEntity,
    force: boolean,
    servers: CloudServer[],
  ): Promise<Array<{ nodeId: string; nodeName: string; operationId: string }>> {
    const deleteOperations: Array<{
      nodeId: string;
      nodeName: string;
      operationId: string;
    }> = [];

    for (const node of cluster.nodes) {
      try {
        // If node has no providerResourceId, it was never created - just delete from DB
        if (!node.providerResourceId) {
          this.logger.warn(
            `Node ${node.serverName} has no providerResourceId (never created), deleting from database only`,
          );

          // Delete node from database immediately
          await this.billingIntervals.closeNodeIntervals(node.id);
          await this.nodeRepository.remove(node);

          this.logger.log(`Node ${node.serverName} removed from database`);
          continue; // Skip to next node
        }

        if (await this.alreadyGone(cluster, node)) {
          this.logger.log(
            `Node ${node.serverName} (${node.providerResourceId}) is already gone from ${cluster.provider}`,
          );
          await this.billingIntervals.closeNodeIntervals(node.id);
          await this.nodeRepository.remove(node);
          continue;
        }

        // Update node status to DELETING
        node.status = NodeStatus.DELETING;
        await this.nodeRepository.save(node);

        // Queue delete-server job for nodes that exist on provider.
        // Use serversService.deleteServer() so that an InfrastructureOperationEntity
        // is created in the database before the job is enqueued. Without the DB record,
        // waitForAllDeletions() cannot observe the job result and silently treats the
        // node as deleted (operation-not-found → assuming completed).
        // Deleting a cluster deletes its machines, and a cluster's machines are
        // running: the server-level `force` only waives that check, which is
        // not what the cluster-level `force` (carry on past errors) means.
        const savedOperation = await this.serversService.deleteServer({
          server_id: node.providerResourceId,
          provider: cluster.provider as CloudProvider,
          force: true,
        });

        deleteOperations.push({
          nodeId: node.id,
          nodeName: node.serverName,
          operationId: savedOperation.id,
        });

        this.logger.log(
          `Queued deletion for node ${node.serverName} (operation: ${savedOperation.id})`,
        );
      } catch (error) {
        // With force=true, log error but continue
        if (force) {
          this.logger.warn(
            `Failed to delete node ${node.serverName} (force mode, continuing): ${error.message}`,
          );

          // Delete from database anyway in force mode
          try {
            await this.billingIntervals.closeNodeIntervals(node.id);
            await this.nodeRepository.remove(node);
            this.logger.log(
              `Node ${node.serverName} forcefully removed from database`,
            );
          } catch (dbError) {
            this.logger.error(
              `Failed to remove node from DB: ${dbError.message}`,
            );
          }

          continue; // Continue to next node
        }

        // Without force, fail the entire operation
        this.logger.error(
          `Failed to queue deletion for node ${node.serverName}:`,
          error.message,
        );
        throw new Error(
          `Failed to delete node ${node.serverName}: ${error.message}`,
        );
      }
    }

    // Orphan sweep: a server can exist on the provider without a usable node
    // record — e.g. creation crashed after the provider made the server but
    // before its id was persisted. Node-based deletion can't see those, so match
    // by Flui's cluster-id label to guarantee nothing of THIS cluster survives.
    await this.sweepOrphanedProviderServers(
      cluster,
      deleteOperations,
      force,
      servers,
    );

    return deleteOperations;
  }

  /**
   * Whether the provider says the server no longer exists. Fails when it exists
   * and is not Flui's, or when the provider could not be read: silence is not
   * proof that a paid server is gone.
   */
  private async alreadyGone(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
  ): Promise<boolean> {
    const provider = cluster.provider as CloudProvider;
    const status = await this.serversService.checkServerStatus(
      node.providerResourceId,
      provider,
    );
    if (status === 'not-found') return true;
    try {
      await this.serversService.validateServerOwnership(
        node.providerResourceId,
        provider,
        `Cannot delete cluster node ${node.serverName}. Node is not managed by Flui.`,
      );
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      throw new Error(
        `${providerName(provider)} could not be read, so the server may still be there.`,
      );
    }
    return false;
  }

  /** The servers the provider does not confirm gone, each with what it said. */
  private async serversStillThere(
    servers: CloudServer[],
    provider: CloudProvider,
  ): Promise<LeftAtProvider[]> {
    const read = await Promise.all(
      servers.map(async ({ name, id }) => {
        const status = await this.serversService
          .checkServerStatus(id, provider)
          .catch(() => 'error');
        return { kind: 'server' as const, name, id, status };
      }),
    );
    return read.filter(({ status }) => status !== 'not-found');
  }

  /**
   * Delete provider servers that belong to this cluster (by Flui labels) but are
   * not tracked as deletable nodes, so a failed/partial create can't leave an
   * orphan the user must clean up by hand.
   */
  private async sweepOrphanedProviderServers(
    cluster: ClusterEntity,
    deleteOperations: Array<{
      nodeId: string;
      nodeName: string;
      operationId: string;
    }>,
    force: boolean,
    known: CloudServer[],
  ): Promise<void> {
    const stuck: string[] = [];
    try {
      const provider = cluster.provider as CloudProvider;
      const handledIds = new Set(
        cluster.nodes
          .map((n) => n.providerResourceId)
          .filter((id): id is string => !!id),
      );

      const servers = await this.serversService.getServersByProvider(provider);
      const orphans = servers.filter((s) => {
        if (!s.id || handledIds.has(s.id)) return false;
        const labels = s.labels ?? [];
        const managed =
          labels.find((l) => l.key === 'managed-by')?.value === 'flui-cloud';
        if (!managed) return false;
        // Match STRICTLY by cluster-id (UUID). Never by name: names are reused
        // across retries AND across separate Flui installations sharing the same
        // provider account (flui-environment is a constant), so a name match
        // could force-delete another installation's servers.
        const cid = labels.find((l) => l.key === 'flui-cluster-id')?.value;
        return cid === cluster.id;
      });

      for (const orphan of orphans) {
        known.push({ name: orphan.name, id: orphan.id });
        this.logger.warn(
          `Sweeping orphaned ${provider} server ${orphan.name} (${orphan.id}) — belongs to cluster ${cluster.name} but is not tracked as a node`,
        );
        try {
          const op = await this.serversService.deleteServer({
            server_id: orphan.id,
            provider,
            force: true,
          });
          deleteOperations.push({
            nodeId: `orphan:${orphan.id}`,
            nodeName: orphan.name,
            operationId: op.id,
          });
        } catch (err: any) {
          this.logger.error(
            `Failed to sweep orphaned server ${orphan.name} (${orphan.id}): ${err?.message ?? err}`,
          );
          stuck.push(`${orphan.name}: ${err?.message ?? err}`);
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `Orphan server sweep skipped for cluster ${cluster.name}: ${err?.message ?? err}`,
      );
    }
    if (stuck.length > 0 && !force) {
      throw new Error(`Failed to delete ${stuck.join('; ')}`);
    }
  }

  /**
   * Wait for all delete operations to complete
   */
  private async waitForAllDeletions(
    deleteOperations: Array<{
      nodeId: string;
      nodeName: string;
      operationId: string;
    }>,
    parentOperationId: string,
    maxWaitTime: number = 600000, // 10 minutes
    force: boolean = false,
  ): Promise<void> {
    const startTime = Date.now();
    const checkInterval = 10000; // 10 seconds
    const pendingOps = new Set(deleteOperations.map((op) => op.operationId));
    const failures: string[] = [];

    this.logger.log(
      `Waiting for ${deleteOperations.length} delete operations to complete...`,
    );

    while (pendingOps.size > 0 && Date.now() - startTime < maxWaitTime) {
      for (const opId of Array.from(pendingOps)) {
        try {
          const operation = await this.operationRepository.findOne({
            where: { id: opId },
          });

          const node = deleteOperations.find((op) => op.operationId === opId);
          if (!operation) {
            pendingOps.delete(opId);
            failures.push(`${node?.nodeName}: the deletion has no record`);
            continue;
          }

          if (
            operation.status === OperationStatus.COMPLETED ||
            operation.status === OperationStatus.FAILED
          ) {
            this.logger.log(
              `Node deletion ${node?.nodeName} ${operation.status} (${opId})`,
            );
            pendingOps.delete(opId);

            if (operation.status === OperationStatus.FAILED) {
              failures.push(
                `${node?.nodeName}: ${operation.metadata?.error || operation.errorMessage || 'Unknown error'}`,
              );
            } else if (node && !node.nodeId.startsWith('orphan:')) {
              await this.billingIntervals.closeNodeIntervals(node.nodeId);
            }
          }
        } catch (error) {
          this.logger.error(`Error checking operation ${opId}:`, error.message);
          pendingOps.delete(opId);
          failures.push(error.message);
        }
      }

      if (pendingOps.size > 0) {
        const progress = Math.floor(
          50 +
            ((deleteOperations.length - pendingOps.size) /
              deleteOperations.length) *
              40,
        );
        await this.updateOperationStatus(
          parentOperationId,
          OperationStatus.IN_PROGRESS,
          {
            message: `Waiting for node deletions... (${deleteOperations.length - pendingOps.size}/${deleteOperations.length} completed)`,
            progress,
          },
        );

        this.logger.debug(
          `Still waiting for ${pendingOps.size} operations to complete...`,
        );
        await this.sleep(checkInterval);
      }
    }

    if (pendingOps.size > 0) {
      failures.push(
        `${pendingOps.size} still not finished after ${Math.round(maxWaitTime / 60000)} minutes`,
      );
    }
    if (failures.length > 0) {
      const reason = `Node deletion failed for ${failures.join('; ')}`;
      if (!force) throw new Error(reason);
      this.logger.warn(`${reason} (removed from Flui anyway)`);
    }

    this.logger.log('All delete operations completed or skipped (force mode)');
  }

  /** In the background: the new nodes reach the control at once, not at the next sweep. */
  private joinOverlayNow(cluster: ClusterEntity): void {
    if (cluster.clusterType !== ClusterType.WORKLOAD) return;
    try {
      const overlay = this.moduleRef?.get(WireGuardReconciliationScheduler, {
        strict: false,
      });
      void overlay?.reconcileNow(cluster);
    } catch (error) {
      this.logger.warn(
        `[wg] ${cluster.name} waits for the next overlay sweep: ${(error as Error).message}`,
      );
    }
  }

  /**
   * To Flui once there is an API server, and between the nodes once they are
   * all there. The periodic sweep does it too, minutes later: a refusal costs
   * the wait.
   */
  private async openFirewallNow(cluster: ClusterEntity): Promise<void> {
    if (cluster.clusterType !== ClusterType.WORKLOAD) return;
    try {
      await this.moduleRef
        ?.get(CrossProviderFirewallService, { strict: false })
        ?.admitControl(cluster.id);
    } catch (error) {
      this.logger.warn(
        `${cluster.name} is opened at the next firewall sweep: ${(error as Error).message}`,
      );
    }
  }

  /**
   * The control's tunnel port admits only its members, so a new node is let
   * through as soon as it has an address. A refusal stays on the operation:
   * it is why the node will not reach the control.
   */
  private async admitOnControlTunnel(
    clusterId: string,
  ): Promise<{ code: string; message: string } | null> {
    if (!managementNetworkOn()) return null;
    const firewall = this.moduleRef?.get(CrossProviderFirewallService, {
      strict: false,
    });
    if (!firewall) return null;
    try {
      await firewall.admitOverlayMembers(clusterId);
      return null;
    } catch (error) {
      const message = `The control's firewall did not admit the new node on the Flui network: ${(error as Error).message}`;
      this.logger.warn(`[add-worker] ${clusterId}: ${message}`);
      return { code: 'CONTROL_TUNNEL_NOT_ADMITTED', message };
    }
  }

  private async updateOperationStep(
    operationId: string,
    stepIndex: number,
    stepProgress: number,
    metadata: Record<string, any> = {},
  ): Promise<void> {
    const operation = await this.operationRepository.findOne({
      where: { id: operationId },
    });

    if (!operation) {
      throw new Error(`Operation ${operationId} not found`);
    }

    // Get saved steps from metadata
    const savedSteps = operation.metadata?.operationSteps || [];

    const stepConfig = getStepConfigFromSaved(savedSteps, stepIndex);
    if (!stepConfig) {
      throw new Error(
        `Invalid step index ${stepIndex} for operation ${operationId}`,
      );
    }

    const overallProgress = calculateOperationProgressFromSaved(
      savedSteps,
      stepIndex,
      stepProgress,
    );

    operation.currentStep = stepConfig.step;
    operation.currentStepIndex = stepIndex;
    operation.totalSteps = savedSteps.length;
    operation.currentStepProgress = stepProgress;
    operation.progress = overallProgress;

    // Update status if provided in metadata
    if (metadata.status) {
      operation.status = metadata.status;
      if (
        metadata.status === OperationStatus.IN_PROGRESS &&
        !operation.startedAt
      ) {
        operation.startedAt = new Date();
      }
      if (metadata.status === OperationStatus.COMPLETED) {
        operation.completedAt = new Date();
      }
    }

    operation.metadata = {
      ...operation.metadata,
      ...metadata,
      stepDescription: stepConfig.description,
      stepWeight: stepConfig.weight,
    };

    await this.operationRepository.save(operation);
  }

  /**
   * Update operation status helper (legacy, kept for delete operations)
   */
  private async updateOperationStatus(
    operationId: string,
    status: OperationStatus,
    metadata: Record<string, any> = {},
  ): Promise<void> {
    const operation = await this.operationRepository.findOne({
      where: { id: operationId },
    });
    if (operation) {
      operation.status = status;
      operation.metadata = { ...operation.metadata, ...metadata };
      operation.updatedAt = new Date();
      await this.operationRepository.save(operation);
    }
  }

  /**
   * Verify all cluster servers are deleted from provider (404 status)
   * This ensures firewalls can be safely deleted without "resource_in_use" errors
   */
  private async verifyServersDeleted(
    cluster: ClusterEntity,
    operationId: string,
    maxWaitTime: number = 120000, // 2 minutes
  ): Promise<void> {
    const startTime = Date.now();
    const checkInterval = 10000; // 10 seconds

    this.logger.log(
      `Verifying ${cluster.nodes.length} servers deleted from provider`,
    );

    // What is still there, and in what state — so the timeout below can say why
    // it timed out instead of only that it did.
    const stillThere = new Map<string, string>();

    while (Date.now() - startTime < maxWaitTime) {
      let allDeleted = true;
      stillThere.clear();

      for (const node of cluster.nodes) {
        if (!node.providerResourceId) {
          continue; // Skip DB-only nodes
        }

        try {
          const status = await this.serversService.checkServerStatus(
            node.providerResourceId,
            cluster.provider as CloudProvider,
          );

          if (status !== 'not-found') {
            allDeleted = false;
            stillThere.set(node.serverName ?? node.providerResourceId, status);
            this.logger.debug(
              `Server ${node.serverName} (${node.providerResourceId}) still exists: ${status}`,
            );
          }
        } catch (error) {
          this.logger.warn(`Error checking server status: ${error.message}`);
          stillThere.set(
            node.serverName ?? node.providerResourceId,
            `could not be checked: ${error.message}`,
          );
          allDeleted = false;
        }
      }

      if (allDeleted) {
        this.logger.log('All servers verified as deleted from provider');
        return;
      }

      await this.updateOperationStatus(
        operationId,
        OperationStatus.IN_PROGRESS,
        {
          message:
            'Waiting for provider to complete server deletions before removing firewalls...',
          progress: 85,
        },
      );

      await this.sleep(checkInterval);
    }

    // The timeout is the symptom; what is still standing, and in what state, is
    // the cause. This sentence travels onto the cluster as `statusReason`, which is the
    // only thing anybody looking at a `deletion_failed` cluster gets to read.
    const remaining = [...stillThere.entries()]
      .map(([name, status]) => `${name} (${status})`)
      .join(', ');
    const seconds = Math.round(maxWaitTime / 1000);
    const which = remaining ? `: ${remaining}` : '';
    throw new Error(
      `The provider still has ${stillThere.size || 'some'} server(s) after ` +
        `${seconds}s${which}. Firewalls are left in place rather than deleted ` +
        `while a server might still be using them.`,
    );
  }

  /**
   * Process stop-cluster job
   */
  @Process('stop-cluster')
  async handleStopCluster(job: Job<StopClusterJobData>): Promise<void> {
    const { operationId, clusterId } = job.data;

    this.logger.log(
      `Processing stop-cluster job for cluster ${clusterId}, operation: ${operationId}`,
    );

    try {
      // Load operation
      const operation = await this.operationRepository.findOne({
        where: { id: operationId },
      });

      if (!operation) {
        throw new Error(`Operation ${operationId} not found`);
      }

      // Update status to IN_PROGRESS
      operation.status = OperationStatus.IN_PROGRESS;
      operation.startedAt = new Date();
      await this.operationRepository.save(operation);

      // Execute the stop operation
      await this.clusterPowerManagementService.executeStopCluster(
        clusterId,
        operationId,
      );

      this.logger.log(
        `Stop-cluster job completed for cluster ${clusterId}, operation: ${operationId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to process stop-cluster job for cluster ${clusterId}:`,
        error.stack || error.message,
      );

      // Update operation status to failed
      const operation = await this.operationRepository.findOne({
        where: { id: operationId },
      });

      if (operation) {
        operation.status = OperationStatus.FAILED;
        operation.metadata = {
          ...operation.metadata,
          error: error.message,
          failedAt: new Date().toISOString(),
        };
        await this.operationRepository.save(operation);
      }

      throw error;
    }
  }

  /**
   * Process start-cluster job
   */
  @Process('start-cluster')
  async handleStartCluster(job: Job<StartClusterJobData>): Promise<void> {
    const { operationId, clusterId } = job.data;

    this.logger.log(
      `Processing start-cluster job for cluster ${clusterId}, operation: ${operationId}`,
    );

    try {
      // Load operation
      const operation = await this.operationRepository.findOne({
        where: { id: operationId },
      });

      if (!operation) {
        throw new Error(`Operation ${operationId} not found`);
      }

      // Update status to IN_PROGRESS
      operation.status = OperationStatus.IN_PROGRESS;
      operation.startedAt = new Date();
      await this.operationRepository.save(operation);

      // Execute the start operation
      await this.clusterPowerManagementService.executeStartCluster(
        clusterId,
        operationId,
      );

      this.logger.log(
        `Start-cluster job completed for cluster ${clusterId}, operation: ${operationId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to process start-cluster job for cluster ${clusterId}:`,
        error.stack || error.message,
      );

      // Update operation status to failed
      const operation = await this.operationRepository.findOne({
        where: { id: operationId },
      });

      if (operation) {
        operation.status = OperationStatus.FAILED;
        operation.metadata = {
          ...operation.metadata,
          error: error.message,
          failedAt: new Date().toISOString(),
        };
        await this.operationRepository.save(operation);
      }

      throw error;
    }
  }

  @Process('attach-cluster-to-vnet')
  async handleAttachClusterToVNet(
    job: Job<AttachClusterToVNetJobData>,
  ): Promise<void> {
    const { operationId, clusterId, vnetConfig } = job.data;
    const startedAt = Date.now();

    this.logger.log(
      `Processing attach-cluster-to-vnet for cluster ${clusterId} (operation ${operationId})`,
    );

    try {
      // === STEP 0: VALIDATE ===
      await this.updateOperationStep(operationId, 0, 0, {
        status: OperationStatus.IN_PROGRESS,
        message: 'Validating VNet/subnet and provider capability',
        clusterId,
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.ATTACH_CLUSTER_TO_VNET,
        resourceType: 'cluster',
        percentage: 0,
        currentStepIndex: 0,
        totalSteps: 3,
        message: 'Validating VNet/subnet...',
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      const cluster = await this.clusterRepository.findOne({
        where: { id: clusterId },
        relations: ['nodes'],
      });
      if (!cluster) {
        throw new Error(`Cluster ${clusterId} not found`);
      }

      // Resolve subnet (auto-pick first if not specified)
      let subnetId = vnetConfig.subnetId;
      if (!subnetId) {
        const subnetsResponse = await this.subnetsService.listSubnets({
          vnetId: vnetConfig.vnetId,
        });
        if (!subnetsResponse.subnets || subnetsResponse.subnets.length === 0) {
          throw new Error(`No subnets found in VNet ${vnetConfig.vnetId}`);
        }
        subnetId = subnetsResponse.subnets[0].id;
        this.logger.log(`Auto-selected subnet ${subnetId}`);
      }

      await this.updateOperationStep(operationId, 0, 100, {
        message: 'VNet/subnet validated',
        resolvedSubnetId: subnetId,
      });

      // === STEP 1: ATTACH NODES ===
      const totalNodes = cluster.nodes.length;
      await this.updateOperationStep(operationId, 1, 0, {
        message: `Attaching ${totalNodes} node${totalNodes > 1 ? 's' : ''} to VNet`,
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.ATTACH_CLUSTER_TO_VNET,
        resourceType: 'cluster',
        percentage: 10,
        currentStepIndex: 1,
        totalSteps: 3,
        message: `Attaching ${totalNodes} node${totalNodes > 1 ? 's' : ''}...`,
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      for (let i = 0; i < cluster.nodes.length; i++) {
        const node = cluster.nodes[i];
        if (!node.providerResourceId) {
          throw new Error(
            `Node ${node.serverName} has no providerResourceId — cannot attach to VNet`,
          );
        }

        // Skip if already attached to this exact subnet (idempotent)
        const existingAttachment = node.metadata?.vnetAttachment;
        if (
          existingAttachment?.vnetId === vnetConfig.vnetId &&
          existingAttachment?.subnetId === subnetId
        ) {
          this.logger.log(
            `Node ${node.serverName} already attached to subnet ${subnetId} — skipping`,
          );
        } else {
          this.logger.log(
            `Attaching node ${node.serverName} (${node.providerResourceId}) to subnet ${subnetId}`,
          );
          await this.subnetsService.attachServerToSubnet(subnetId, {
            serverId: node.providerResourceId,
            ip:
              vnetConfig.autoAssignIp === false
                ? (vnetConfig as { ip?: string }).ip
                : undefined,
          });

          node.metadata = {
            ...node.metadata,
            vnetAttachment: {
              vnetId: vnetConfig.vnetId,
              subnetId,
              attachedAt: new Date().toISOString(),
              autoAssignedIp: vnetConfig.autoAssignIp !== false,
            },
          };
          await this.nodeRepository.save(node);
        }

        const stepProgress = Math.round(((i + 1) / totalNodes) * 100);
        await this.updateOperationStep(operationId, 1, stepProgress, {
          message: `Attached ${i + 1}/${totalNodes} nodes`,
          attachedNode: node.serverName,
        });
        this.infraGateway.emitProgress(operationId, clusterId, {
          operationId,
          resourceId: clusterId,
          operationType: OperationType.ATTACH_CLUSTER_TO_VNET,
          resourceType: 'cluster',
          percentage: 10 + Math.round(((i + 1) / totalNodes) * 80),
          currentStepIndex: 1,
          totalSteps: 3,
          message: `Attached node ${node.serverName} (${i + 1}/${totalNodes})`,
          timestamp: new Date(),
        } as InfrastructureOperationProgressDto);
      }

      // === STEP 2: PERSIST CLUSTER VNET CONFIG ===
      await this.updateOperationStep(operationId, 2, 50, {
        message: 'Persisting cluster VNet configuration',
      });

      cluster.metadata = {
        ...cluster.metadata,
        vnetConfig: {
          vnetId: vnetConfig.vnetId,
          subnetId,
          autoAssignIp: vnetConfig.autoAssignIp !== false,
        },
      };
      await this.clusterRepository.save(cluster);
      await this.vnetsService.ensureClusterIdLabel(
        vnetConfig.vnetId,
        clusterId,
      );

      await this.updateOperationStep(operationId, 2, 100, {
        status: OperationStatus.COMPLETED,
        message: 'Cluster attached to VNet',
        completedAt: new Date().toISOString(),
        nodeCount: totalNodes,
        vnetId: vnetConfig.vnetId,
        subnetId,
      });
      this.infraGateway.emitCompleted(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.ATTACH_CLUSTER_TO_VNET,
        resourceType: 'cluster',
        duration: Date.now() - startedAt,
        timestamp: new Date(),
      } as InfrastructureOperationCompletedDto);

      this.logger.log(
        `✅ Cluster ${cluster.name} attached to VNet ${vnetConfig.vnetId} (${totalNodes} nodes)`,
      );
    } catch (error) {
      this.logger.error(
        `❌ Attach cluster ${clusterId} to VNet failed: ${error.message}`,
        error.stack,
      );

      const failedOp = await this.operationRepository.findOne({
        where: { id: operationId },
      });
      if (failedOp) {
        failedOp.status = OperationStatus.FAILED;
        failedOp.errorMessage = error.message;
        failedOp.completedAt = new Date();
        failedOp.metadata = {
          ...failedOp.metadata,
          error: error.message,
          stack: error.stack,
          clusterId,
          failedAt: new Date().toISOString(),
        };
        await this.operationRepository.save(failedOp);
      }

      this.infraGateway.emitFailed(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.ATTACH_CLUSTER_TO_VNET,
        resourceType: 'cluster',
        error: error.message,
        timestamp: new Date(),
      } as InfrastructureOperationFailedDto);

      throw error;
    }
  }

  /**
   * Brings an existing cluster onto the management overlay.
   *
   * The one job here that restarts K3s on a live master, which is why it is a
   * job at all: it takes minutes, and its outcome — including a rollback that
   * put the master back exactly as it was — belongs in the operation record.
   */
  @Process('recover-node-access')
  async handleRecoverNodeAccess(job: Job<RecoverNodeAccessJob>): Promise<void> {
    const recovery = this.moduleRef?.get(NodeAccessRecoveryService, {
      strict: false,
    });
    if (!recovery) throw new Error('Node access recovery is not available');
    await recovery.run(job.data);
  }

  @Process('enrol-cluster-overlay')
  async handleEnrolClusterOverlay(
    job: Job<{ operationId: string; clusterId: string }>,
  ): Promise<void> {
    const { operationId, clusterId } = job.data;
    const operation = await this.operationRepository.findOne({
      where: { id: operationId },
    });
    if (!operation) throw new Error(`Operation ${operationId} not found`);

    operation.status = OperationStatus.IN_PROGRESS;
    operation.startedAt = new Date();
    operation.progress = 10;
    await this.operationRepository.save(operation);

    try {
      const result = await this.apiServerSan.enrolOverlayAddress(clusterId);
      operation.status = OperationStatus.COMPLETED;
      operation.progress = 100;
      operation.completedAt = new Date();
      operation.metadata = {
        ...operation.metadata,
        outcome: result.outcome,
        // Read back from the master rather than assumed: the database records
        // what Flui asked for, the certificate says what TLS will accept.
        certificateIps: result.certificateIps,
      };
      await this.operationRepository.save(operation);
      this.logger.log(
        `Overlay enrolment ${result.outcome} for cluster ${clusterId}`,
      );
    } catch (error) {
      operation.status = OperationStatus.FAILED;
      operation.completedAt = new Date();
      operation.metadata = {
        ...operation.metadata,
        error: error.message,
        failedAt: new Date().toISOString(),
      };
      await this.operationRepository.save(operation);
      this.logger.error(
        `Overlay enrolment failed for cluster ${clusterId}: ${error.message}`,
      );
      throw error;
    }
  }

  @Process('add-worker')
  async handleAddWorker(job: Job<AddWorkerJobData>): Promise<void> {
    const {
      operationId,
      clusterId,
      count,
      providerFirewallIds,
      serverType,
      region,
      haRole,
      temporary,
    } = job.data;
    const startedAt = Date.now();
    this.logger.log(
      `Processing add-worker: cluster=${clusterId} count=${count} shape=${serverType ?? 'cluster default'} region=${region ?? 'cluster default'} (operation ${operationId})`,
    );

    const preExistingNodeIds = new Set<string>();
    const preCluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
      relations: ['nodes'],
    });
    preCluster?.nodes?.forEach((n) => preExistingNodeIds.add(n.id));

    try {
      // STEP 0 - VALIDATE
      await this.updateOperationStep(operationId, 0, 0, {
        status: OperationStatus.IN_PROGRESS,
        message: 'Validating cluster + VNet',
        clusterId,
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.ADD_WORKER,
        resourceType: 'cluster',
        percentage: 0,
        currentStepIndex: 0,
        totalSteps: 4,
        message: 'Validating cluster',
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      const cluster = await this.clusterRepository.findOne({
        where: { id: clusterId },
        relations: ['nodes'],
      });
      if (!cluster) {
        throw new Error(`Cluster ${clusterId} not found`);
      }
      const capabilities = this.capabilitiesFactory
        .getCapabilitiesService(cluster.provider as CloudProvider)
        .getStaticCapabilities();
      if (!nodesCanJoin(cluster, capabilities)) {
        throw new Error('Cluster has no VNet attached');
      }

      await this.updateOperationStep(operationId, 0, 100, {
        message: 'Cluster ready for worker addition',
      });

      // STEP 1 - PROVISION
      await this.updateOperationStep(operationId, 1, 0, {
        message: `Provisioning ${count} worker${count > 1 ? 's' : ''}`,
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.ADD_WORKER,
        resourceType: 'cluster',
        percentage: 5,
        currentStepIndex: 1,
        totalSteps: 4,
        message: `Provisioning ${count} worker${count > 1 ? 's' : ''}...`,
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      const created = await this.orchestrationService.createWorkerNodes(
        cluster,
        count,
        operationId,
        providerFirewallIds,
        serverType,
        region,
        haRole,
        temporary,
      );

      await this.updateOperationStep(operationId, 1, 100, {
        message: `${created.length} worker${created.length > 1 ? 's' : ''} provisioned`,
      });

      // STEP 2 - JOIN (already handled inside createWorkerNodes; report)
      await this.updateOperationStep(operationId, 2, 100, {
        message: 'Workers joined K3s cluster',
      });

      const admission = await this.admitOnControlTunnel(clusterId);
      await this.clusterFirewallIntegrationService.syncHostLayer(clusterId);
      await this.openFirewallNow(cluster);
      const completionWarnings = operationWarnings(
        admission,
        await joinControlHub(cluster, this.moduleRef, this.logger),
      );

      // Master-protection: a control cluster crossing single-node → multi-node
      // gets its master tainted so new pods land on the fresh worker(s). A worker
      // that leaves again does not count: everything would move there and back.
      await this.maybeProtectMasterOnScaleOut(
        cluster,
        nodesThatStay(preCluster?.nodes).length,
        temporary ? 0 : created.length,
      );

      // STEP 3 - FINALIZE
      await this.clusterRepository.update(clusterId, {
        nodeCount: (cluster.nodeCount || 0) + created.length,
      });

      const refreshedCluster = await this.clusterRepository.findOne({
        where: { id: clusterId },
      });
      if (refreshedCluster) {
        await this.registerClusterInGrafana(refreshedCluster);
      }

      await this.updateOperationStep(operationId, 3, 100, {
        status: OperationStatus.COMPLETED,
        message: `Added ${created.length} worker${created.length > 1 ? 's' : ''}`,
        addedNodeIds: created.map((n) => n.id),
        ...(completionWarnings.length
          ? {
              warnings: [
                ...((
                  await this.operationRepository.findOne({
                    where: { id: operationId },
                  })
                )?.metadata?.warnings ?? []),
                ...completionWarnings,
              ],
            }
          : {}),
        completedAt: new Date().toISOString(),
      });
      this.infraGateway.emitCompleted(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.ADD_WORKER,
        resourceType: 'cluster',
        duration: Date.now() - startedAt,
        timestamp: new Date(),
      } as InfrastructureOperationCompletedDto);

      const orderedBy = await this.initiatorOf(operationId);
      for (const node of created) {
        await this.nodeEvents.record({
          event: 'node-joined',
          clusterId,
          operationId,
          node: node.serverName,
          shape: node.serverType ?? serverType ?? cluster.nodeSize,
          region: node.region ?? region ?? cluster.region,
          minutes: Math.round((Date.now() - startedAt) / 60_000),
          by: orderedBy,
        });
      }

      this.joinOverlayNow(cluster);
      this.logger.log(
        `add-worker completed: cluster=${clusterId} added=${created.length}`,
      );
    } catch (error) {
      this.logger.error(
        `add-worker failed for cluster ${clusterId}: ${error.message}`,
        error.stack,
      );

      let orphansRemoved = 0;
      try {
        const currentNodes = await this.nodeRepository.find({
          where: { clusterId },
        });
        const orphans = currentNodes.filter(
          (n) =>
            !preExistingNodeIds.has(n.id) &&
            (!n.providerResourceId || n.status === NodeStatus.CREATING),
        );
        for (const o of orphans) {
          await this.billingIntervals.closeNodeIntervals(o.id);
          await this.nodeRepository.delete({ id: o.id });
          orphansRemoved++;
        }
        const surviving = currentNodes.length - orphansRemoved;
        await this.clusterRepository.update(clusterId, {
          nodeCount: surviving,
        });
        if (orphansRemoved > 0) {
          this.logger.log(
            `add-worker cleanup: removed ${orphansRemoved} orphan node row(s) for cluster ${clusterId}`,
          );
        }
      } catch (cleanupErr) {
        this.logger.warn(
          `add-worker orphan cleanup failed for cluster ${clusterId}: ${cleanupErr.message}`,
        );
      }

      await this.markOperationFailed(operationId, error, {
        orphansRemoved,
        soldOut: error instanceof ServerRefused && error.soldOut,
      });
      await this.nodeEvents.record({
        event: 'purchase-failed',
        clusterId,
        operationId,
        shape: serverType ?? preCluster?.nodeSize ?? null,
        region: region ?? preCluster?.region ?? null,
        error: error.message,
        by: await this.initiatorOf(operationId),
      });
      this.infraGateway.emitFailed(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.ADD_WORKER,
        resourceType: 'cluster',
        error: error.message,
        timestamp: new Date(),
      } as InfrastructureOperationFailedDto);
      throw error;
    }
  }

  private async initiatorOf(operationId: string): Promise<string | null> {
    const operation = await this.operationRepository.findOne({
      where: { id: operationId },
    });
    const by = (operation?.metadata as { initiatedBy?: unknown } | undefined)
      ?.initiatedBy;
    return typeof by === 'string' ? by : null;
  }

  @Process('remove-worker')
  async handleRemoveWorker(job: Job<RemoveWorkerJobData>): Promise<void> {
    const { operationId, clusterId, nodeId } = job.data;
    const startedAt = Date.now();
    this.logger.log(
      `Processing remove-worker: cluster=${clusterId} node=${nodeId} (operation ${operationId})`,
    );

    const warnings: Array<{
      code: string;
      reason: string;
      details?: Record<string, any>;
    }> = [];

    try {
      const cluster = await this.clusterRepository.findOne({
        where: { id: clusterId },
        relations: ['nodes'],
      });
      if (!cluster) throw new Error(`Cluster ${clusterId} not found`);

      const node = cluster.nodes?.find((n) => n.id === nodeId);
      if (!node) throw new Error(`Node ${nodeId} not in cluster ${clusterId}`);

      if (await this.handedOn(job, node.serverName)) return;
      warnings.push(...(await this.holdUnsafeRemoval(cluster, node)));
      // The master of a control cluster takes apps again once the last worker
      // is gone. Opening it after the drain left everything the worker ran with
      // nowhere to start, the API and the dashboard among them.
      await this.maybeUntaintMasterOnScaleIn(
        cluster,
        nodesThatStay(cluster.nodes).filter((n) => n.id !== node.id).length,
      );

      // STEP 0 - CORDON
      await this.updateOperationStep(operationId, 0, 0, {
        status: OperationStatus.IN_PROGRESS,
        message: 'Cordoning worker node',
        clusterId,
        nodeId,
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.REMOVE_WORKER,
        resourceType: 'cluster',
        percentage: 0,
        currentStepIndex: 0,
        totalSteps: 5,
        message: `Cordoning ${node.serverName}`,
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      const masterIp = cluster.masterIpAddress;
      const nodeName = node.serverName;
      const unknownToCluster = warnings.some(
        (w) => w.code === NODE_UNKNOWN_TO_CLUSTER,
      );
      if (!unknownToCluster) {
        await this.cordonNode(masterIp, nodeName, warnings);
      }
      await this.updateOperationStep(operationId, 0, 100, {
        message: 'Cordon step done',
      });

      // STEP 1 - DRAIN
      await this.updateOperationStep(operationId, 1, 0, {
        message: 'Draining workloads',
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.REMOVE_WORKER,
        resourceType: 'cluster',
        percentage: 10,
        currentStepIndex: 1,
        totalSteps: 5,
        message: `Draining ${nodeName}`,
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      if (masterIp && !unknownToCluster) {
        try {
          await this.runOnMaster(
            masterIp,
            `kubectl drain ${nodeName} --ignore-daemonsets --delete-emptydir-data --timeout=660s`,
            680000,
          );
        } catch (e) {
          warnings.push({
            code: 'DRAIN_FAILED',
            reason: e.message,
            details: { nodeName },
          });
          this.logger.warn(`Drain failed for ${nodeName}: ${e.message}`);
          this.infraGateway.emitProgress(operationId, clusterId, {
            operationId,
            resourceId: clusterId,
            operationType: OperationType.REMOVE_WORKER,
            resourceType: 'cluster',
            percentage: 30,
            currentStepIndex: 1,
            totalSteps: 5,
            message: `Drain failed: ${e.message}`,
            timestamp: new Date(),
          } as InfrastructureOperationProgressDto);
          await this.assertSafeToDestroy(masterIp, nodeName, e.message);
        }
      } else if (!unknownToCluster) {
        warnings.push({
          code: 'DRAIN_SKIPPED',
          reason: 'Master address unavailable',
        });
      }
      await this.updateOperationStep(operationId, 1, 100, {
        message: 'Drain step done',
        warnings,
      });
      const removedBy = await this.initiatorOf(operationId);
      const drainProblem = warnings.find(
        (w) => w.code === 'DRAIN_FAILED' || w.code === 'DRAIN_SKIPPED',
      );
      await this.nodeEvents.record({
        event: 'node-drained',
        clusterId,
        operationId,
        node: node.serverName,
        shape: node.serverType ?? null,
        region: node.region ?? null,
        by: removedBy,
        warning: drainProblem
          ? `It could not be emptied cleanly (${drainProblem.reason}); it was removed anyway.`
          : null,
      });

      node.status = NodeStatus.DELETING;
      await this.nodeRepository.save(node);
      warnings.push(
        ...(await leaveControlHub(
          cluster,
          nodeId,
          this.moduleRef,
          this.logger,
        )),
      );

      // STEP 2 - DELETE SERVER
      await this.updateOperationStep(operationId, 2, 0, {
        message: 'Deleting worker server from provider',
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.REMOVE_WORKER,
        resourceType: 'cluster',
        percentage: 40,
        currentStepIndex: 2,
        totalSteps: 5,
        message: `Deleting server ${nodeName}`,
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      if (node.providerResourceId) {
        const probeStatus = async (label: string) => {
          try {
            const s = await this.serversService.checkServerStatus(
              node.providerResourceId,
              cluster.provider as CloudProvider,
            );
            this.logger.log(
              `[remove-worker probe] ${label} server=${node.providerResourceId} providerStatus=${s}`,
            );
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            this.logger.log(
              `[remove-worker probe] ${label} server=${node.providerResourceId} status=UNAVAILABLE (${msg})`,
            );
          }
        };

        await probeStatus('before-delete');

        const deleteOp = await this.serversService.deleteServer({
          server_id: node.providerResourceId,
          provider: cluster.provider as CloudProvider,
          force: true,
        });

        await probeStatus('right-after-delete-action');

        await this.waitForAllDeletions(
          [
            {
              nodeId: node.id,
              nodeName: node.serverName,
              operationId: deleteOp.id,
            },
          ],
          operationId,
          600000,
          false,
        );

        await probeStatus('after-action-completed');
        setTimeout(() => probeStatus('+5s'), 5000);
        setTimeout(() => probeStatus('+15s'), 15000);
        setTimeout(() => probeStatus('+30s'), 30000);
      } else {
        this.logger.warn(
          `Node ${nodeName} has no providerResourceId — DB-only removal`,
        );
      }

      await this.billingIntervals.closeNodeIntervals(node.id);
      await this.nodeRepository.delete({ id: node.id });
      await this.clusterRepository.update(clusterId, {
        nodeCount: Math.max((cluster.nodeCount || 1) - 1, 0),
      });

      await this.updateOperationStep(operationId, 2, 100, {
        message: 'Worker server deleted',
      });
      await this.nodeEvents.record({
        event: 'node-removed',
        clusterId,
        operationId,
        node: node.serverName,
        shape: node.serverType ?? null,
        region: node.region ?? null,
        by: removedBy,
      });

      // STEP 3 - DELETE NODE FROM K3S CONTROL PLANE
      await this.updateOperationStep(operationId, 3, 0, {
        message: 'Removing node from K3s control plane',
      });
      this.infraGateway.emitProgress(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.REMOVE_WORKER,
        resourceType: 'cluster',
        percentage: 90,
        currentStepIndex: 3,
        totalSteps: 5,
        message: `Removing ${nodeName} from K3s`,
        timestamp: new Date(),
      } as InfrastructureOperationProgressDto);

      if (masterIp) {
        try {
          await this.runOnMaster(
            masterIp,
            `kubectl delete node ${nodeName} --ignore-not-found=true --timeout=60s && ` +
              `kubectl delete secret -n kube-system ${nodeName}.node-password.k3s --ignore-not-found=true --timeout=30s`,
            90000,
          );
        } catch (e) {
          warnings.push({
            code: 'K3S_NODE_DELETE_FAILED',
            reason: e.message,
            details: { nodeName },
          });
          this.logger.warn(
            `kubectl delete node failed for ${nodeName}: ${e.message} — node may remain in K3s as ghost`,
          );
        }
      } else {
        warnings.push({
          code: 'K3S_NODE_DELETE_SKIPPED',
          reason: 'Master address unavailable',
        });
      }
      await this.updateOperationStep(operationId, 3, 100, {
        message: 'K3s node removal step done',
      });

      // Master-protection: if this was the last worker, the control cluster is
      // single-node again — untaint the master so workloads can schedule on it.
      await this.maybeUntaintMasterOnScaleIn(
        cluster,
        nodesThatStay(cluster.nodes).filter((n) => n.id !== node.id).length,
      );

      // STEP 4 - FINALIZE
      await this.updateOperationStep(operationId, 4, 100, {
        status: OperationStatus.COMPLETED,
        message:
          warnings.length > 0
            ? `Worker removed with ${warnings.length} warning(s)`
            : 'Worker removed cleanly',
        warnings,
        completedAt: new Date().toISOString(),
      });

      // Emit dedicated drain-failed event so the frontend can surface a persistent toast
      const drainWarning = warnings.find((w) => w.code === 'DRAIN_FAILED');
      if (drainWarning) {
        this.infraGateway.emitProgress(operationId, clusterId, {
          operationId,
          resourceId: clusterId,
          operationType: OperationType.REMOVE_WORKER,
          resourceType: 'cluster',
          percentage: 100,
          currentStepIndex: 4,
          totalSteps: 5,
          message: `worker:drain_failed: ${drainWarning.reason}`,
          timestamp: new Date(),
        } as InfrastructureOperationProgressDto);
      }

      this.infraGateway.emitCompleted(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.REMOVE_WORKER,
        resourceType: 'cluster',
        duration: Date.now() - startedAt,
        timestamp: new Date(),
      } as InfrastructureOperationCompletedDto);

      this.logger.log(
        `remove-worker completed: cluster=${clusterId} node=${nodeId} warnings=${warnings.length}`,
      );
    } catch (error) {
      this.logger.error(
        `remove-worker failed for cluster ${clusterId} node ${nodeId}: ${error.message}`,
        error.stack,
      );
      await this.markOperationFailed(operationId, error, { warnings });
      this.infraGateway.emitFailed(operationId, clusterId, {
        operationId,
        resourceId: clusterId,
        operationType: OperationType.REMOVE_WORKER,
        resourceType: 'cluster',
        error: error.message,
        timestamp: new Date(),
      } as InfrastructureOperationFailedDto);
      throw error;
    }
  }

  /**
   * A copy of the API never empties the node it runs on: the drain would stop
   * it, and the removal with it, halfway. It hands the job to another copy a
   * minute later; when no other copy ever takes it, it says so and touches
   * nothing.
   */
  private async handedOn(
    job: Job<RemoveWorkerJobData>,
    nodeName: string,
  ): Promise<boolean> {
    if (!process.env.NODE_NAME || process.env.NODE_NAME !== nodeName) {
      return false;
    }
    if ((job.data.heldRetries ?? 0) >= REMOVAL_HAND_ON_LIMIT) {
      throw new Error(
        `Nothing was changed: the Flui API that took this removal runs on ${nodeName} itself, and no other copy took it after ${REMOVAL_HAND_ON_LIMIT} tries. Run a copy of the Flui API on another machine first.`,
      );
    }
    await retryHeldDelivery(
      job,
      this.logger,
      `Removal of ${nodeName} (this copy runs on it)`,
    );
    return true;
  }

  /**
   * Refuses a removal that would leave something with nowhere to run, before
   * the node is touched. A node the control plane has already lost is let
   * through: what ran there is gone, and holding the removal back would only
   * strand a server nobody is using.
   */
  private async holdUnsafeRemoval(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
  ): Promise<
    Array<{ code: string; reason: string; details?: Record<string, any> }>
  > {
    if (cluster.masterIpAddress) {
      try {
        const readiness = await this.nodeReadiness(
          cluster.masterIpAddress,
          node.serverName,
        );
        if (readiness === 'unknown-to-cluster') {
          return [
            {
              code: NODE_UNKNOWN_TO_CLUSTER,
              reason:
                'The cluster does not know this node, so nothing runs on it and there was nothing to empty.',
            },
          ];
        }
        if (readiness === 'not-ready') return [];
      } catch {
        // Unreadable is not lost: the preflight below asks again and holds.
      }
    }
    const preflight = await removalPreflight(
      cluster,
      node,
      this.moduleRef,
      this.logger,
    );
    if (preflight.held) throw new Error(preflight.held);
    const line = movesSentence(preflight.moves);
    return line
      ? [
          {
            code: 'APPS_MOVED',
            reason: line,
            details: { moves: preflight.moves },
          },
        ]
      : [];
  }

  /**
   * What the control plane says of a node. One it has never heard of, or no
   * longer lists, is an answer and not a failed reading: a server whose join
   * failed holds no work, and refusing to give it back keeps it billed.
   */
  private async nodeReadiness(
    masterIp: string,
    nodeName: string,
  ): Promise<'ready' | 'not-ready' | 'unknown-to-cluster'> {
    const answer = await this.runOnMaster(
      masterIp,
      `kubectl get node ${nodeName} --ignore-not-found -o jsonpath='{.metadata.name}={.status.conditions[?(@.type=="Ready")].status}'`,
      30000,
    );
    const said = answer.trim().replaceAll("'", '');
    if (said === '' || said === '=') return 'unknown-to-cluster';
    return said.endsWith('=True') ? 'ready' : 'not-ready';
  }

  /**
   * Runs a command on a cluster's master, authenticated with a certificate
   * minted for the call.
   *
   * A master outlives the key pair its server was created with, and the CA is
   * the only credential guaranteed to still be trusted there; a stored key is
   * refused on any cluster whose master was not created with that exact pair.
   */
  private async runOnMaster(
    masterIp: string,
    command: string,
    timeoutMs: number,
  ): Promise<string> {
    return this.hostCommand.run(
      { host: masterIp, port: 22, user: 'root' },
      command,
      {
        timeoutMs,
      },
    );
  }

  /**
   * Guards the step that destroys the machine.
   *
   * A node that still carries pods has to be emptied first, or the workloads
   * die with the server and the operation reports success over the top of it. A
   * node the control plane has already lost cannot be emptied at all, and
   * holding the removal back there would only strand a server nobody is using.
   * So a failed drain is survivable for exactly one kind of node: one Kubernetes
   * already reports as not ready. Anything we cannot establish counts against
   * proceeding.
   */
  private async assertSafeToDestroy(
    masterIp: string,
    nodeName: string,
    drainFailure: string,
  ): Promise<void> {
    let readiness: Awaited<ReturnType<typeof this.nodeReadiness>>;
    try {
      readiness = await this.nodeReadiness(masterIp, nodeName);
    } catch (e) {
      throw new Error(
        `Refusing to destroy ${nodeName}: it could not be drained ` +
          `(${drainFailure}) and its state could not be read either ` +
          `(${(e as Error).message}).`,
      );
    }
    if (readiness !== 'ready') return;
    throw new Error(
      `Refusing to destroy ${nodeName}: the node is still ready and could ` +
        `not be drained (${drainFailure}). Its workloads would be killed ` +
        `with the server.`,
    );
  }

  private async cordonNode(
    masterIp: string | null | undefined,
    nodeName: string,
    warnings: Array<{
      code: string;
      reason: string;
      details?: Record<string, any>;
    }>,
  ): Promise<void> {
    if (!masterIp) {
      warnings.push({
        code: 'CORDON_SKIPPED',
        reason: 'Master address unavailable',
      });
      return;
    }
    try {
      await this.runOnMaster(masterIp, `kubectl cordon ${nodeName}`, 30000);
    } catch (e) {
      warnings.push({ code: 'CORDON_FAILED', reason: (e as Error).message });
      this.logger.warn(
        `Cordon failed for ${nodeName}: ${(e as Error).message} — continuing`,
      );
    }
  }

  /**
   * Applies or removes the standard control-plane taint on the master(s) of a
   * control cluster, so new pods land on workers once the cluster scales out.
   * Best-effort: a failed taint must not fail the scaling operation.
   */
  /**
   * Taint the master on scale-out / untaint on scale-in for a control cluster,
   * persist the flag, and log loudly. Applied via the k8s API (not SSH).
   */
  private async applyMasterProtection(
    cluster: ClusterEntity,
    apply: boolean,
  ): Promise<void> {
    const encrypted =
      cluster.kubeconfigEncrypted ??
      (await this.clusterRepository.findOne({ where: { id: cluster.id } }))
        ?.kubeconfigEncrypted;
    if (!encrypted) {
      this.logger.warn(
        '[master-protection] skipped: cluster kubeconfig unavailable',
      );
      return;
    }
    const kubeconfig = this.encryptionService.decrypt(encrypted);
    const ok = await this.kubernetesService.setControlPlaneTaint(
      kubeconfig,
      apply,
    );
    if (!ok) return;

    // Re-fetch without relations so save() doesn't cascade the (possibly stale) nodes.
    const fresh = await this.clusterRepository.findOne({
      where: { id: cluster.id },
    });
    if (fresh) {
      fresh.metadata = { ...fresh.metadata, masterProtection: apply };
      await this.clusterRepository.save(fresh);
    }

    if (apply) {
      this.logger.warn(
        `[master-protection] Master of control cluster ${cluster.name} tainted ` +
          `(control-plane:NoSchedule). New pods will schedule on workers. ` +
          `Disable with 'flui env set-master-protection off'.`,
      );
      await this.moveOffMaster(cluster, kubeconfig);
    } else {
      this.logger.warn(
        `[master-protection] Master of control cluster ${cluster.name} untainted ` +
          `— cluster is single-node again, workloads can schedule on the master.`,
      );
    }
  }

  private async moveOffMaster(
    cluster: ClusterEntity,
    kubeconfig: string,
  ): Promise<void> {
    try {
      const evacuation = this.moduleRef?.get(MasterEvacuationService, {
        strict: false,
      });
      if (!evacuation) return;
      const plan = await evacuation.moveOff(kubeconfig);
      const moved = plan.move.map((ref) => `${ref.namespace}/${ref.name}`);
      this.logger.log(
        `[master-protection] ${cluster.name}: moving to workers [${moved.join(', ')}]` +
          (plan.stays.length
            ? `; staying for lack of room [${plan.stays.join(', ')}]`
            : ''),
      );
    } catch (err) {
      this.logger.warn(
        `[master-protection] ${cluster.name}: could not move work off the master: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Whether a run of the creation must stop before doing anything; a Bull
   * retry after a failed attempt starts over from CREATING.
   */
  /**
   * The creation saves the cluster it read at its start; once a deletion has
   * begun that would bring the cluster back, and the deletion, which reads the
   * nodes once, would leave every server bought after it running.
   */
  /**
   * The nodes are read once, so a creation still buying servers must stop
   * first; it does at its next check, between servers or while it waits.
   */
  private async waitForCreationToStop(clusterId: string): Promise<void> {
    const deadline = Date.now() + CREATION_STOP_WAIT_MS;
    while (Date.now() < deadline) {
      const running = await this.operationRepository.findOne({
        where: {
          operationType: OperationType.CREATE_CLUSTER,
          resourceId: clusterId,
          status: In([OperationStatus.PENDING, OperationStatus.IN_PROGRESS]),
        },
      });
      if (!running) return;
      this.logger.log(
        `Deletion of ${clusterId} waits for its creation ${running.id} to stop`,
      );
      await new Promise((r) => setTimeout(r, CREATION_STOP_POLL_MS));
    }
    this.logger.warn(
      `Creation of ${clusterId} did not stop within ${CREATION_STOP_WAIT_MS / 60_000} minutes; deleting what exists now`,
    );
  }

  private async stopIfDestroyed(clusterId: string): Promise<void> {
    await stopIfDestroyed(this.clusterRepository, clusterId);
  }

  private async resumeOrStop(
    cluster: ClusterEntity,
    operationId: string,
  ): Promise<boolean> {
    if (!beingDestroyed(cluster)) {
      if (cluster.status === ClusterStatus.ERROR) {
        cluster.status = ClusterStatus.CREATING;
        await this.clusterRepository.save(cluster);
      }
      return false;
    }
    this.logger.warn(
      `Cluster ${cluster.name} was destroyed; its creation is not run again`,
    );
    await this.updateOperationStep(operationId, 0, 100, {
      status: OperationStatus.CANCELLED,
      message: 'The cluster was destroyed before its creation finished',
    });
    return true;
  }

  /** The workers a standard cluster asked for, or the servers bought to join later. */
  private async createInitialNodes(
    cluster: ClusterEntity,
    workerCount: number,
    operationId: string,
    providerFirewallIds: string[],
    ha: {
      plan: HaCreationPlan | undefined;
      bought: { purchases: Promise<HaPurchase[]> } | null;
      early: EarlyPurchase | null;
      k3sReadyAt: string;
    },
  ): Promise<{
    nodeCount: number;
    stepResult: Record<string, unknown>;
    ha: HaJoined | null;
  }> {
    if (!ha.plan || !ha.bought) {
      if (ha.early) {
        await this.earlyWorkers.join(cluster, ha.early, operationId, () =>
          this.stopIfDestroyed(cluster.id),
        );
      } else {
        await this.orchestrationService.createWorkerNodes(
          cluster,
          workerCount,
          operationId,
          providerFirewallIds,
        );
      }
      return {
        nodeCount: 1 + workerCount,
        stepResult: { message: `All ${workerCount} worker nodes created` },
        ha: null,
      };
    }
    const joined = await this.haServerJoin.joinBought(
      cluster,
      ha.plan,
      ha.bought,
      operationId,
      (step, progress, data) =>
        this.updateOperationStep(operationId, step, progress, data),
      () => this.stopIfDestroyed(cluster.id),
    );
    return {
      nodeCount: 1 + joined.joined,
      stepResult: {
        message: joined.joinedMessage,
        k3sReadyAt: ha.k3sReadyAt,
        serversJoinedAt: joined.joinedAt,
      },
      ha: joined,
    };
  }

  /** How the creation ends: a cluster across three locations waits for the install and says what it reached. */
  /**
   * Ready once Flui finished installing on the master, not when K3s answered:
   * the components it installs come minutes later. A cluster whose install
   * stopped or ran late still exists, so that is said, not undone.
   */
  private async completionOf(
    cluster: ClusterEntity,
    operationId: string,
    ha: HaJoined | null,
    k3sReadyAt: string,
    { stepIndex = 4, ready = 'Multi-node cluster ready' } = {},
  ): Promise<Record<string, unknown>> {
    const platform = await this.haServerJoin.waitForPlatform(
      cluster,
      (step, progress, data) =>
        this.updateOperationStep(operationId, step, progress, data),
      stepIndex,
      () => this.stopIfDestroyed(cluster.id),
      () =>
        this.orchestrationService.tailMasterInstallLog(cluster, operationId),
    );
    return {
      message: [ha?.readyMessage ?? ready, platform.problem]
        .filter(Boolean)
        .join('. '),
      k3sReadyAt,
      platformInstalledAt: platform.at,
      ...(ha && {
        serversJoinedAt: ha.joinedAt,
        missingLocations: ha.missing,
      }),
    };
  }

  /** Taints the master when a control cluster crosses single-node → multi-node. */
  private async maybeProtectMasterOnScaleOut(
    cluster: ClusterEntity,
    preNodeCount: number,
    addedCount: number,
  ): Promise<void> {
    if (!isControlClusterType(cluster.clusterType)) return;
    if (preNodeCount > 1 || addedCount <= 0) return;
    await this.applyMasterProtection(cluster, true);
  }

  /** Untaints the master when a control cluster returns to single-node. */
  private async maybeUntaintMasterOnScaleIn(
    cluster: ClusterEntity,
    remainingNodeCount: number,
  ): Promise<void> {
    if (!isControlClusterType(cluster.clusterType)) return;
    if (remainingNodeCount > 1) return;
    await this.applyMasterProtection(cluster, false);
  }

  private async markOperationFailed(
    operationId: string,
    error: Error,
    extraMetadata: Record<string, any> = {},
  ): Promise<void> {
    const op = await this.operationRepository.findOne({
      where: { id: operationId },
    });
    if (!op) return;
    op.status = OperationStatus.FAILED;
    op.errorMessage = error.message;
    op.completedAt = new Date();
    op.metadata = {
      ...op.metadata,
      ...extraMetadata,
      error: error.message,
      stack: error.stack,
      failedAt: new Date().toISOString(),
    };
    await this.operationRepository.save(op);
  }

  /**
   * Helper to sleep
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Register workload cluster in Grafana control cluster
   * Called automatically after cluster becomes READY
   */
  private async registerClusterInGrafana(
    cluster: ClusterEntity,
  ): Promise<void> {
    // Only register WORKLOAD clusters (not control clusters)
    if (cluster.clusterType !== ClusterType.WORKLOAD) {
      this.logger.debug(
        `Skipping Grafana registration for ${cluster.clusterType} cluster ${cluster.name}`,
      );
      return;
    }

    try {
      this.logger.log(
        `Registering cluster ${cluster.name} in Grafana control cluster`,
      );

      // Check if control cluster exists
      const obsCluster = await this.grafanaConfigService.getControlCluster();
      if (!obsCluster) {
        this.logger.warn(
          'No control cluster found - skipping Grafana registration',
        );
        return;
      }

      // Add datasources to Grafana
      await this.grafanaDatasourceService.addClusterDatasources(cluster);

      this.logger.log(
        `✅ Cluster ${cluster.name} successfully registered in Grafana`,
      );
    } catch (error) {
      // Grafana is an operator's tool beside Flui: a failure here never fails
      // the cluster, but it has to say where it asked, or a wrong GRAFANA_URL
      // (an API running outside the cluster) reads like a broken Grafana.
      const where = [
        error.config?.baseURL,
        error.config?.method?.toUpperCase(),
        error.config?.url,
      ]
        .filter(Boolean)
        .join(' ');
      const request = where ? ` (${where})` : '';
      this.logger.warn(
        `Cluster ${cluster.name} is ready, but it was not added to Grafana: ${error.message}${request}. Retry with POST /infrastructure/clusters/${cluster.id}/refresh-grafana.`,
      );
    }
  }
}

function givenBackWords(server: GivenBackServer): string {
  if (server.outcome === 'given-back') return 'given back';
  if (server.outcome === 'never-installed') {
    return 'the install never ran there, nothing to give back';
  }
  return server.problem ?? 'not given back';
}
