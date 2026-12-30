import * as k8s from '@kubernetes/client-node';
import { ModuleRef } from '@nestjs/core';
import { ScalingEngineService } from '../scaling/engine/scaling-engine.service';
import { WhatIfAnswer } from '../scaling/engine/what-if.core';
import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Not } from 'typeorm';
import { KubernetesService } from '../shared/services/kubernetes.service';
import {
  ResourceAvailabilityResponseDto,
  ResourceAvailabilityReason,
} from './dto/resource-availability.dto';
import {
  BuildResourcesResponseDto,
  BuildResourceStatus,
} from './dto/build-resources.dto';
import {
  BUILD_JOB_CPU_REQUEST,
  BUILD_JOB_MEMORY_REQUEST,
} from '../../app-builds/services/build-job.service';
import { ClusterEntity, ClusterStatus } from './entities/cluster.entity';
import { ClusterNodeEntity } from './entities/cluster-node.entity';
import { InfrastructureOperationEntity } from '../servers/entities/infrastructure-operations.entity';
import { CreateClusterDto } from './dto/create-cluster.dto';
import { ClusterResponseDto } from './dto/cluster-response.dto';

// Import new modular services
import { ClusterValidationService } from './services/cluster-validation.service';
import { ClusterCreationService } from './services/cluster-creation.service';
import { ClusterDeletionService } from './services/cluster-deletion.service';
import { ClusterMapperService } from './services/cluster-mapper.service';
import { ClusterOperationsService } from './services/cluster-operations.service';
import { ClusterPowerManagementService } from './services/cluster-power-management.service';
import { AutoscaleActuationService } from './services/autoscale-actuation.service';
import {
  AutoscaleActuation,
  describeCapacityOutcome,
  resolveAutoscaleActuation,
} from './services/autoscale-actuation';
import { InstanceReservationsService } from './services/instance-reservations.service';
import {
  ClusterRoom,
  HeldRoom,
  hasRoom,
  outstanding,
  usable,
  waitingApart,
} from '../../stacks/core/instance-room.core';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import {
  ARM_SERVER_WARNING_CODE,
  ServerArchitecture,
  normaliseArchitecture,
} from '../../providers/core/catalogue/server-architecture';
import {
  ReconcileStatusResponseDto,
  ClusterPowerOperationResponseDto,
} from './dto/cluster-power-management.dto';

const NOTHING_HELD = { cpu: 0, memory: 0 };
const HELD_REFUSED =
  'There would be room on this cluster, but it is held for a temporary instance being prepared. Add a server, or remove that instance, and try again.';
const HELD_ACCEPTED =
  'The room left on this cluster is held for a temporary instance being prepared. This is accepted all the same: if both do not fit, one waits until there is room, and Flui adds a server when it can.';

export interface LiveNodeFacts {
  takesNewApps: boolean;
  architecture: ServerArchitecture | null;
}

export interface CreateClusterJobData {
  operationId: string;
  clusterId: string;
}

export interface DeleteClusterJobData {
  operationId: string;
  clusterId: string;
  force: boolean;
}

export interface StopClusterJobData {
  operationId: string;
  clusterId: string;
}

export interface StartClusterJobData {
  operationId: string;
  clusterId: string;
}

/**
 * Main orchestrator service for cluster operations
 * Delegates to specialized services for better separation of concerns
 */
@Injectable()
export class ClustersService {
  private readonly logger = new Logger(ClustersService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    private readonly clusterValidationService: ClusterValidationService,
    private readonly clusterCreationService: ClusterCreationService,
    private readonly clusterDeletionService: ClusterDeletionService,
    private readonly clusterMapperService: ClusterMapperService,
    private readonly clusterOperationsService: ClusterOperationsService,
    private readonly clusterPowerManagementService: ClusterPowerManagementService,
    private readonly encryptionService: EncryptionService,
    private readonly kubernetesService: KubernetesService,
    private readonly actuationService: AutoscaleActuationService,
    private readonly moduleRef: ModuleRef,
    @Optional()
    private readonly reservations?: InstanceReservationsService,
  ) {}

  /**
   * Create a new K3s cluster
   */
  async createCluster(
    dto: CreateClusterDto,
  ): Promise<InfrastructureOperationEntity> {
    const warning =
      await this.clusterValidationService.validateCreateClusterRequest(dto);
    if (warning) {
      this.logger.log(`Cluster ${dto.name} on ${dto.nodeSize}: ${warning}`);
    }

    return await this.clusterCreationService.createCluster(
      dto,
      warning ? [{ code: ARM_SERVER_WARNING_CODE, message: warning }] : [],
    );
  }

  /**
   * Delete a cluster
   */
  async deleteCluster(
    clusterId: string,
    removeAnyway: boolean = false,
  ): Promise<InfrastructureOperationEntity> {
    // Delegate to deletion service
    return await this.clusterDeletionService.deleteCluster(
      clusterId,
      removeAnyway,
    );
  }

  /**
   * Get cluster by ID
   */
  async getCluster(
    clusterId: string,
    includeRealStatus: boolean = false,
  ): Promise<ClusterResponseDto> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
      relations: ['nodes'],
    });

    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }

    // If real-time status is requested, enrich with provider data
    if (includeRealStatus) {
      return this.clusterPowerManagementService.enrichClusterWithRealStatus(
        cluster,
      );
    }

    return this.clusterMapperService.mapToDto(cluster);
  }

  /**
   * List all clusters (excluding deleted)
   */
  async listClusters(): Promise<ClusterResponseDto[]> {
    const clusters = await this.clusterRepository.find({
      where: {
        status: Not(ClusterStatus.DELETED),
      },
      relations: ['nodes'],
      order: {
        createdAt: 'DESC',
      },
    });

    return this.clusterMapperService.mapToDtos(clusters);
  }

  /**
   * Get cluster entity by ID (for internal use)
   */
  async getClusterEntity(clusterId: string): Promise<ClusterEntity> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
      relations: ['nodes'],
    });

    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }

    return cluster;
  }

  /**
   * Get kubeconfig for cluster
   */
  async getKubeconfig(clusterId: string): Promise<string> {
    return await this.clusterOperationsService.getKubeconfig(clusterId);
  }

  /**
   * Get cluster nodes
   */
  async getClusterNodes(clusterId: string): Promise<ClusterNodeEntity[]> {
    return await this.clusterOperationsService.getClusterNodes(clusterId);
  }

  /**
   * What the cluster itself says about each node, by node name, from one
   * listing: whether it takes new apps (a taint or a cordon is the fact, and
   * any flag stored about it is only a memory of it) and the CPU architecture
   * it runs on. Null when the cluster could not be asked.
   */
  async liveNodeFacts(
    clusterId: string,
  ): Promise<Map<string, LiveNodeFacts> | null> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster?.kubeconfigEncrypted) return null;
    try {
      const coreApi = this.kubernetesService
        .makeKubeConfig(
          this.encryptionService.decrypt(cluster.kubeconfigEncrypted),
        )
        .makeApiClient(k8s.CoreV1Api);
      const nodes = await coreApi.listNode();
      return new Map(
        (nodes.items ?? []).map((node) => [
          node.metadata?.name ?? '',
          {
            takesNewApps:
              !node.spec?.unschedulable &&
              !(node.spec?.taints ?? []).some(
                (t) => t.effect === 'NoSchedule' || t.effect === 'NoExecute',
              ),
            architecture: normaliseArchitecture(
              node.status?.nodeInfo?.architecture,
            ),
          },
        ]),
      );
    } catch {
      return null;
    }
  }

  async registerByosNode(
    clusterId: string,
    input: {
      serverName: string;
      nodeType?: 'worker' | 'master';
      ipAddress?: string;
      privateIp?: string;
      byos?: { host?: string; port?: number; user?: string };
    },
  ): Promise<ClusterNodeEntity> {
    return await this.clusterOperationsService.registerByosNode(
      clusterId,
      input,
    );
  }

  /**
   * Update cluster metadata
   */
  async updateClusterMetadata(
    clusterId: string,
    metadata: Record<string, any>,
  ): Promise<ClusterResponseDto> {
    return await this.clusterOperationsService.updateClusterMetadata(
      clusterId,
      metadata,
    );
  }

  /**
   * Update node metadata
   */
  async updateNodeMetadata(
    clusterId: string,
    nodeId: string,
    metadata: Record<string, any>,
  ): Promise<ClusterNodeEntity> {
    return await this.clusterOperationsService.updateNodeMetadata(
      clusterId,
      nodeId,
      metadata,
    );
  }

  /**
   * Reconcile cluster tags (deprecated - stub implementation)
   */
  async reconcileClusterTags(
    clusterId: string,
    force: boolean,
    includeFirewalls: boolean,
  ): Promise<any> {
    return await this.clusterOperationsService.reconcileClusterTags(
      clusterId,
      force,
      includeFirewalls,
    );
  }

  /**
   * Reconcile cluster firewalls (deprecated - use new desired-state API)
   */
  async reconcileClusterFirewalls(
    clusterId: string,
    options: { force: boolean; autoMatchTemplates: boolean },
  ): Promise<any> {
    return await this.clusterOperationsService.reconcileClusterFirewalls(
      clusterId,
      options,
    );
  }

  /**
   * Stop all servers in a cluster (async operation)
   */
  async stopCluster(
    clusterId: string,
  ): Promise<ClusterPowerOperationResponseDto> {
    return await this.clusterPowerManagementService.stopClusterAsync(clusterId);
  }

  /**
   * Start all servers in a cluster (async operation)
   */
  async startCluster(
    clusterId: string,
  ): Promise<ClusterPowerOperationResponseDto> {
    return await this.clusterPowerManagementService.startClusterAsync(
      clusterId,
    );
  }

  /**
   * Reconcile cluster status with real provider state
   */
  async reconcileClusterStatus(
    clusterId: string,
    autoFix: boolean = false,
  ): Promise<ReconcileStatusResponseDto> {
    return await this.clusterPowerManagementService.reconcileClusterStatus(
      clusterId,
      autoFix,
    );
  }

  /**
   * Check whether a cluster has sufficient resources for a new deployment.
   *
   * @param clusterId      - Target cluster UUID
   * @param cpuRequest     - CPU request in millicores (e.g. 250 for "250m")
   * @param memoryRequest  - Memory request in mebibytes (e.g. 256 for "256Mi")
   * @param replicas       - Number of replicas (default 1)
   * @param profileName    - Human-readable profile name for the response (optional)
   * @param stackInstanceId - The temporary instance it is for, which must not
   *   be refused the room it reserved itself (optional)
   */
  async checkResourceAvailability(
    clusterId: string,
    cpuRequest: number,
    memoryRequest: number,
    replicas: number = 1,
    profileName: string | null = null,
    stackInstanceId?: string,
  ): Promise<ResourceAvailabilityResponseDto> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }

    const { room, held: reserved } = await this.readRoom(clusterId);
    const { total, used } = room;
    const held = outstanding(reserved, used.byNamespace, stackInstanceId);

    // Apply 10% safety margin
    const availableCpu = usable(total.cpu) - used.cpu - held.cpu;
    const availableMemory = usable(total.memory) - used.memory - held.memory;

    const requiredCpu = cpuRequest * replicas;
    const requiredMemory = memoryRequest * replicas;

    const hasEnoughCpu = availableCpu >= requiredCpu;
    const hasEnoughMemory = availableMemory >= requiredMemory;
    const autoscalingEnabled = cluster.autoscalingEnabled ?? false;

    // Whether a node will actually appear, not whether a flag says it might.
    // The flag was set on clusters where nothing drives scaling, so the gate
    // used to wave a deployment through into a cluster that would never grow.
    const actuation = resolveAutoscaleActuation(
      await this.actuationService.resolveFacts(cluster.provider, cluster.id),
    );
    const willGrow = actuation === AutoscaleActuation.AUTOMATIC;

    let canDeploy: boolean;
    let reason: ResourceAvailabilityReason = null;
    let onlyHeld = false;
    const need = { cpuMillicores: requiredCpu, peakMemoryMi: requiredMemory };
    const placement =
      hasEnoughCpu && hasEnoughMemory
        ? null
        : await this.placementFor(
            clusterId,
            cpuRequest,
            memoryRequest,
            replicas,
          );
    const answered =
      placement && placement.verdict !== 'unknown' ? placement : null;

    if (hasEnoughCpu && hasEnoughMemory) {
      canDeploy = true;
    } else if (answered?.verdict === 'fits') {
      onlyHeld =
        (held.cpu > 0 || held.memory > 0) && !hasRoom(room, held, need, 'fits');
      canDeploy = !onlyHeld || willGrow;
      if (onlyHeld) {
        reason = willGrow ? 'autoscaling_pending' : 'insufficient_resources';
      }
    } else if (answered) {
      canDeploy = answered.verdict === 'buys' && willGrow;
      reason = canDeploy ? 'autoscaling_pending' : 'insufficient_resources';
    } else if (willGrow) {
      canDeploy = true;
      reason = 'autoscaling_pending';
      onlyHeld = hasRoom(room, NOTHING_HELD, need);
    } else {
      canDeploy = false;
      reason = 'insufficient_resources';
      onlyHeld = hasRoom(room, NOTHING_HELD, need);
    }
    const waiting = waitingApart(used.waiting, reserved);
    const crowded =
      canDeploy &&
      !reason &&
      (waiting.cpu > 0 || waiting.memory > 0) &&
      !hasRoom(
        room,
        { cpu: held.cpu + waiting.cpu, memory: held.memory + waiting.memory },
        need,
        answered ? 'fits' : null,
      );

    const formatCpu = (mc: number) => `${mc}m`;
    const formatMem = (mi: number) =>
      mi >= 1024 ? `${(mi / 1024).toFixed(1).replace('.0', '')}Gi` : `${mi}Mi`;

    let reasonMessage: string | null = null;
    if (onlyHeld) {
      reasonMessage = canDeploy ? HELD_ACCEPTED : HELD_REFUSED;
    } else if (reason) {
      reasonMessage =
        answered?.sentence ?? describeCapacityOutcome(actuation, reason);
    }

    return {
      canDeploy,
      reason,
      profile: profileName,
      required: {
        cpu: formatCpu(requiredCpu),
        memory: formatMem(requiredMemory),
      },
      available: {
        cpu: formatCpu(Math.max(availableCpu, 0)),
        memory: formatMem(Math.max(availableMemory, 0)),
      },
      total: { cpu: formatCpu(total.cpu), memory: formatMem(total.memory) },
      used: { cpu: formatCpu(used.cpu), memory: formatMem(used.memory) },
      autoscalingEnabled,
      actuation,
      reasonMessage,
      // Where scaling saw room is the very room that is held.
      placement: onlyHeld ? null : placement,
      heldForInstances:
        held.cpu > 0 || held.memory > 0
          ? { cpu: formatCpu(held.cpu), memory: formatMem(held.memory) }
          : null,
      warning: crowded
        ? `Containers already waiting to start need ${formatCpu(waiting.cpu)} of CPU and ${formatMem(waiting.memory)} of memory. With them there is not room for everything, so something may have to wait.`
        : null,
    };
  }

  /** What a cluster has and gives, with the room held for temporary instances. */
  async readRoom(
    clusterId: string,
  ): Promise<{ room: ClusterRoom; held: HeldRoom[] }> {
    const kubeconfig = await this.getKubeconfig(clusterId);
    const held = (await this.reservations?.on(clusterId)) ?? [];
    const [total, used] = await Promise.all([
      this.kubernetesService.getNodeAllocatable(kubeconfig),
      this.kubernetesService.getPodResourceRequests(kubeconfig),
    ]);
    return { room: { total, used }, held };
  }

  private async placementFor(
    clusterId: string,
    cpuMillicores: number,
    memoryMi: number,
    replicas: number,
  ): Promise<WhatIfAnswer | null> {
    try {
      const engine = this.moduleRef.get(ScalingEngineService, {
        strict: false,
      });
      return await engine.whatIf(clusterId, {
        cpuMillicores,
        memoryMi,
        replicas,
      });
    } catch (err) {
      this.logger.warn(
        `Scaling could not say where ${memoryMi}Mi would run on ${clusterId}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  async getBuildResources(
    clusterId: string,
  ): Promise<BuildResourcesResponseDto> {
    const check = await this.checkResourceAvailability(
      clusterId,
      BUILD_JOB_CPU_REQUEST,
      BUILD_JOB_MEMORY_REQUEST,
    );

    let status: BuildResourceStatus;
    if (check.canDeploy && check.reason === null) {
      status = 'ok';
    } else if (check.reason === 'autoscaling_pending') {
      status = 'autoscaling_required';
    } else {
      status = 'insufficient';
    }

    return {
      status,
      required: check.required,
      available: check.available,
      total: check.total,
      used: check.used,
      autoscalingEnabled: check.autoscalingEnabled,
      message: check.reasonMessage,
    };
  }
}
