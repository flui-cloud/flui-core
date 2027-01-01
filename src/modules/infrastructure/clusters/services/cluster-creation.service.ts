import { chosenNameServers } from '../../../name-servers/name-servers.dto';
import {
  Injectable,
  Logger,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { ManagementAddressResolver } from '../../shared/services/management-address.resolver';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  BOOTSTRAP_CONFIG,
  installedReleaseOf,
} from '../../../../config/bootstrap.config';
import { RELEASE } from '../../../../config/release.config';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import {
  ClusterEntity,
  ClusterStatus,
  ClusterType,
} from '../entities/cluster.entity';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../servers/entities/infrastructure-operations.entity';
import { CreateClusterDto } from '../dto/create-cluster.dto';
import { sharedVolumeGb } from '../utils/shared-volume-size';
import { HaCreationPlan } from '../utils/ha-creation-plan.core';
import { HaPlanResponseDto } from '../dto/ha-creation-plan.dto';
import {
  HaCreationPlanService,
  shapeNameVia,
} from './ha-creation-plan.service';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { ClusterFirewallIntegrationService } from './cluster-firewall-integration.service';
import { CapabilitiesProviderFactory } from '../../../providers/core/factories/capabilities-provider.factory';
import { CloudProvider } from '../../../providers/enums/cloud-provider.enum';
import {
  PROVIDER_NOT_OFFERED,
  isUnofferedProvider,
  providerNotOfferedReason,
} from '../../../providers/core/offered-providers';
import { ProviderFactory } from '../../../providers/core/factories/provider.factory';
import {
  getFirewallRulesForClusterType,
  sanitizeApiServerFirewallRules,
} from '../../firewalls/templates/firewall-rules.template';
import { FirewallReconciliationService } from '../../firewalls/services/firewall-reconciliation.service';
import { FirewallRuleDto } from '../../../providers/dto/firewall.dto';
import {
  estimateCreateDurationSeconds,
  getOperationSteps,
} from '../../operations/helpers/operation-steps.helper';
import { CreateClusterJobData } from '../clusters.service';
import { VNetSubnetEntity } from '../../vnets/entities/vnet-subnet.entity';
import { regionsServedByNetworkZone } from '../../../providers/core/network-zones';
import { VNetImplementation } from '../../vnets/entities/vnet.entity';
import { ByosVNetService } from './byos-vnet.service';
import { ClusterOwnNetworkService } from './cluster-own-network.service';
import {
  generateNipHostnameToken,
  isValidNipHostnameToken,
} from '../../../dns/utils/nip-token.util';
import { HostnameMode } from '../../../dns/enums/hostname-mode.enum';
import { managementNetworkOn } from '../../networking/management-network.state';
import type { OperationWarning } from '../processors/control-hub-hooks';
import {
  LIVE_CONTROL_ORDER,
  liveControlWhere,
} from '../utils/live-control-cluster.util';
import { createClusterTimeoutMs } from '../utils/creation-time-limits.util';

/** What a cluster across three locations changes in its creation; nothing for a standard one. */
function haCreationFacts(plan: HaCreationPlan | null) {
  if (!plan) {
    return {
      firstShape: null,
      clusterMetadata: {},
      operationMetadata: {},
      serverZones: [] as string[],
    };
  }
  return {
    firstShape: plan.first.shape,
    clusterMetadata: { highAvailability: 'three-locations' },
    operationMetadata: { haPlan: plan },
    serverZones: plan.servers.map((s) => s.zone),
  };
}

/**
 * Service responsible for cluster creation logic
 */
@Injectable()
export class ClusterCreationService {
  private readonly logger = new Logger(ClusterCreationService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operationRepository: Repository<InfrastructureOperationEntity>,
    @InjectRepository(VNetSubnetEntity)
    private readonly vnetSubnetRepository: Repository<VNetSubnetEntity>,
    @InjectQueue('infrastructure') private readonly infrastructureQueue: Queue,
    private readonly encryptionService: EncryptionService,
    private readonly clusterFirewallIntegrationService: ClusterFirewallIntegrationService,
    private readonly capabilitiesFactory: CapabilitiesProviderFactory,
    private readonly firewallReconciliation: FirewallReconciliationService,
    private readonly managementAddress: ManagementAddressResolver,
    private readonly byosVNetService: ByosVNetService,
    @Optional() private readonly providers?: ProviderFactory,
    @Optional() private readonly haPlans?: HaCreationPlanService,
    @Optional() private readonly ownNetwork?: ClusterOwnNetworkService,
  ) {}

  /**
   * Create a new K3s cluster
   */
  async createCluster(
    dto: CreateClusterDto,
    warnings: OperationWarning[] = [],
  ): Promise<InfrastructureOperationEntity> {
    this.logger.log(`Creating cluster: ${dto.name}`);

    // Generate and encrypt K3s token
    const k3sToken = this.encryptionService.generateK3sToken();
    const k3sTokenEncrypted = this.encryptionService.encrypt(k3sToken);
    const k3sAgentTokenEncrypted = this.encryptionService.encrypt(
      this.encryptionService.generateK3sToken(),
    );

    // Determine cluster type from metadata
    const metadata = dto.metadata || {};
    const clusterType =
      metadata.isControlCluster || metadata.isObservabilityCluster
        ? ClusterType.CONTROL
        : ClusterType.WORKLOAD;

    // Resolve the environment-level VNet/Subnet (seeded at bootstrap by the CLI).
    // Same-provider clusters join this shared private network so intra- and
    // inter-cluster traffic stays off the public interface. A cross-provider
    // workload can't attach to it (the network lives on the control's provider),
    // so it must bring its own VNet on its own provider — cross-provider
    // reachability is handled by firewall peer rules, not a shared L2.
    const envSubnet = await this.environmentSubnet();
    if (!envSubnet) {
      throw new BadRequestException(
        'No environment subnet registered. The CLI must provision a VNet/Subnet during `flui env create` before any cluster can be created.',
      );
    }

    const isCrossProvider = envSubnet.vnet?.provider !== dto.provider;
    const buildsNetwork =
      isCrossProvider &&
      !dto.vnetConfig &&
      !!this.ownNetwork?.canBuild(dto.provider);
    let hasUsableSubnet: boolean;
    if (isCrossProvider) {
      if (dto.vnetConfig) {
        await this.assertVnetServesRegion(dto);
        metadata.vnetConfig = {
          vnetId: dto.vnetConfig.vnetId,
          subnetId: dto.vnetConfig.subnetId,
          autoAssignIp: dto.vnetConfig.autoAssignIp ?? true,
        };
        this.logger.log(
          `Cross-provider cluster ${dto.name} (${dto.provider}) attached to its own VNet ${dto.vnetConfig.vnetId}`,
        );
      } else {
        this.logger.log(
          `Cross-provider cluster ${dto.name} (${dto.provider}) has no VNet supplied; deferring to provider policy`,
        );
      }
      hasUsableSubnet =
        !!dto.vnetConfig ||
        buildsNetwork ||
        this.buildsItsOwnNetwork(dto.provider);
    } else {
      metadata.vnetConfig = {
        vnetId: envSubnet.vnetId,
        subnetId: envSubnet.id,
        autoAssignIp: true,
      };
      this.logger.log(
        `Cluster ${dto.name} attached to environment subnet ${envSubnet.id} (${envSubnet.ipRange})`,
      );
      hasUsableSubnet = true;
    }

    const nameServers = chosenNameServers(dto);
    assertOwnedHost(dto, clusterType);
    await this.enforceProviderPolicies(dto, clusterType, hasUsableSubnet);
    const sharedStorageVolumeSizeGb = sharedVolumeGb(
      dto.sharedStorageVolumeSizeGb,
      this.capabilitiesFactory
        .getCapabilitiesService(dto.provider)
        .getStaticCapabilities().smallestVolumeGb,
    );
    const haPlan = (await this.haPlans?.plan(dto)) ?? null;
    const ha = haCreationFacts(haPlan);

    // Resolve nip.io hostname token: when running in IP mode, every cluster gets
    // a unique token segment so the LE domain set differs between recreations,
    // avoiding the 5-certs-per-7-days rate limit.
    const hostnameMode = dto.endpointHostnameMode ?? HostnameMode.IP;
    let nipHostnameToken: string | null = null;
    if (hostnameMode === HostnameMode.IP) {
      if (dto.nipHostnameToken) {
        if (!isValidNipHostnameToken(dto.nipHostnameToken)) {
          throw new BadRequestException(
            'nipHostnameToken must match [a-z0-9-], 1-30 chars, no leading/trailing dash.',
          );
        }
        nipHostnameToken = dto.nipHostnameToken;
      } else {
        nipHostnameToken = generateNipHostnameToken();
      }
      this.logger.log(
        `Cluster ${dto.name} nip.io hostname token: ${nipHostnameToken}`,
      );
    }

    // Create cluster record
    const cluster = this.clusterRepository.create({
      name: dto.name,
      provider: dto.provider,
      region: dto.region,
      nodeSize: await this.clusterNodeSize(dto, ha.firstShape),
      nodeCount: 0, // Will be updated as nodes are created
      minNodes: dto.minNodes,
      maxNodes: dto.maxNodes,
      k3sTokenEncrypted,
      k3sAgentTokenEncrypted,
      k3sVersion: dto.k3sVersion,
      ...installedReleaseOf(BOOTSTRAP_CONFIG.scriptsBaseUrl, RELEASE),
      status: ClusterStatus.CREATING,
      clusterType,
      sshKeyIds: dto.sshKeys,
      image: dto.image,
      diskSizeGb: dto.diskSizeGb,
      endpointHostnameMode: dto.endpointHostnameMode,
      nipHostnameToken,
      // Flui shared storage (§14 of scaling doc). Default enabled for all
      // cluster types unless explicitly disabled via --no-shared-storage.
      // The architecture works on both OBSERVABILITY and WORKLOAD clusters;
      // the cluster-type discriminator is only for the future split where
      // observability gets its own dedicated topology.
      sharedStorageEnabled:
        dto.provider !== CloudProvider.BYOS &&
        dto.sharedStorageEnabled !== false,
      sharedStorageVolumeSizeGb,
      metadata: {
        ...metadata,
        ...ha.clusterMetadata,
        serverIsolation: 'on',
        nameServers,
      },
    });

    const savedCluster = await this.clusterRepository.save(cluster);
    this.logger.log(`Cluster record created: ${savedCluster.id}`);

    // Unconditional on a provider that has no private network of its own:
    // deriving one from an address the machine happens to carry is guessing,
    // and on any host running containers the guess is a container bridge. The
    // only choice left is the range, and only to dodge a collision.
    //
    // Before the job is queued, not after: the first node reserves its address
    // on this network while it is being provisioned, and a network that arrives
    // later would leave the master with a `--node-ip` nobody assigned.
    if (this.buildsItsOwnNetwork(dto.provider)) {
      const built = await this.byosVNetService.ensureClusterVNet(
        savedCluster.id,
        { ipRange: dto.fluiManagedNetwork?.ipRange },
      );
      savedCluster.metadata = {
        ...savedCluster.metadata,
        vnetConfig: { vnetId: built.vnetId, subnetId: built.subnetId },
      };
      this.logger.log(
        `Cluster ${dto.name} is on the Flui network at ${built.ipRange}`,
      );
    }
    if (buildsNetwork) await this.buildNetworkAtProvider(savedCluster);

    const desiredRules = await this.firewallReconciliation.openToOwnNetwork(
      savedCluster,
      await this.buildDesiredFirewallRules(
        dto.firewallRules || [],
        envSubnet.ipRange,
      ),
    );

    // Managed-API firewalls (Hetzner, Scaleway) are a cloud resource that can
    // exist before any server does, and get attached to nodes as they're
    // created — so creating it here, before nodes, is how those providers
    // want it. Host-nftables (OVH, BYOS) has no such resource: "the firewall"
    // IS an nftables ruleset applied over SSH to a real node, which doesn't
    // exist yet at this point. Reconciling it here would always fail with "no
    // reachable SSH endpoint" — so for that backend, defer it to the queue
    // processor, right after the master node comes up (see
    // handleCreateCluster in cluster-queue.processor.ts).
    const firewallBackend = this.capabilitiesFactory
      .getCapabilitiesService(dto.provider)
      .getStaticCapabilities().firewall.backend;
    const firewallDeferred = firewallBackend === 'host-nftables';

    let providerFirewallId: string | null = null;
    if (!firewallDeferred) {
      try {
        providerFirewallId =
          await this.clusterFirewallIntegrationService.createAndReconcileFirewall(
            savedCluster,
            desiredRules,
          );
        this.logger.log(
          `Firewall created for cluster ${savedCluster.id}: ${providerFirewallId}`,
        );
      } catch (error) {
        this.logger.error(
          `Failed to create firewall for cluster ${savedCluster.id}: ${error.message}`,
          error.stack,
        );
        // Firewall creation failure should fail cluster creation
        const left = buildsNetwork
          ? await this.ownNetwork?.remove(savedCluster)
          : null;
        await this.clusterRepository.delete(savedCluster.id);
        throw new BadRequestException(
          `Failed to create cluster firewall: ${error.message}${stillThere(left)}`,
        );
      }
    } else {
      this.logger.log(
        `Firewall reconciliation deferred for cluster ${savedCluster.id} (${dto.provider} uses host-nftables — needs a node to SSH into)`,
      );
    }

    // Use worker count directly from DTO
    const workerCount = dto.workerCount;

    // Generate dynamic steps based on cluster configuration
    const withFirewall = !!providerFirewallId;
    const operationSteps = getOperationSteps(OperationType.CREATE_CLUSTER, {
      workerCount,
      withFirewall,
      haServers: ha.serverZones,
    });

    // Create operation for tracking
    const operation = this.operationRepository.create({
      operationType: OperationType.CREATE_CLUSTER,
      status: OperationStatus.PENDING,
      resourceType: 'cluster',
      resourceName: dto.name,
      resourceId: savedCluster.id,
      provider: dto.provider,
      totalSteps: operationSteps.length,
      currentStepIndex: 0,
      currentStepProgress: 0,
      metadata: {
        clusterConfig: dto,
        estimatedDurationInSeconds: estimateCreateDurationSeconds(
          workerCount + ha.serverZones.length,
        ),
        providerFirewallId, // Single firewall ID (not array) — null when deferred
        operationSteps: operationSteps, // Fixed: was 'steps', now 'operationSteps'
        desiredFirewallRules: firewallDeferred ? desiredRules : undefined,
        ...ha.operationMetadata,
        ...(warnings.length ? { warnings } : {}),
      },
    });

    const savedOperation = await this.operationRepository.save(operation);

    // Queue cluster creation job
    const jobData: CreateClusterJobData = {
      operationId: savedOperation.id,
      clusterId: savedCluster.id,
    };

    await this.infrastructureQueue.add('create-cluster', jobData, {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 2000,
      },
      timeout: createClusterTimeoutMs({
        workers: workerCount ?? 0,
        laterServers: ha.serverZones.length,
        ownServer: dto.provider === CloudProvider.BYOS,
      }),
    });

    this.logger.log(
      `Cluster creation job queued for cluster ${savedCluster.id} with operation ${savedOperation.id}`,
    );

    return savedOperation;
  }

  /**
   * Resolve the firewall rules to seed at cluster creation. An empty input is an
   * explicit deny-all firewall (documented DTO behaviour) and is passed through
   * untouched; when rules are supplied we sanitize the API-server rule and then
   * enforce the 80/443, workload-SSH and dual-stack invariants so the same
   * server-side guarantees hold at create time as on every later update.
   */
  private async buildDesiredFirewallRules(
    providedRules: FirewallRuleDto[],
    subnetCidr: string,
  ): Promise<FirewallRuleDto[]> {
    // Resolved here rather than left to the 5-minute peer reconciler: the master
    // is SSHed into within seconds of this firewall being applied.
    const controlIps =
      await this.firewallReconciliation.resolveControlEgressIps();
    // A client that sends no rules (the CLI) still needs a reachable node: a
    // provider firewall with no rules drops everything inbound.
    const openSources = controlIps.length ? [] : ['0.0.0.0/0', '::/0'];
    const base: FirewallRuleDto[] = providedRules.length
      ? providedRules
      : getFirewallRulesForClusterType('workload', openSources);
    return FirewallReconciliationService.ensureDualStackWildcards(
      FirewallReconciliationService.ensureWorkloadSshFromControl(
        FirewallReconciliationService.ensureRequiredIngress(
          sanitizeApiServerFirewallRules(base, subnetCidr),
        ),
        controlIps,
      ),
    );
  }

  /** The first server's size; a cluster across three locations names it in its plan. */
  private async clusterNodeSize(
    dto: CreateClusterDto,
    planned: string | null,
  ): Promise<string> {
    return planned ?? this.shapeNameFor(dto.provider, dto.nodeSize);
  }

  private async shapeNameFor(
    provider: string,
    nodeSize: string,
  ): Promise<string> {
    return shapeNameVia(this.providers, provider, nodeSize);
  }

  /** What creating a cluster across three locations would buy now, without buying it. */
  async previewHighAvailability(
    query: Parameters<HaCreationPlanService['preview']>[0],
  ): Promise<HaPlanResponseDto> {
    return this.haPlans!.preview(query);
  }

  private async buildNetworkAtProvider(cluster: ClusterEntity): Promise<void> {
    try {
      const { vnetId, subnetId } = await this.ownNetwork!.build(cluster);
      cluster.metadata = {
        ...cluster.metadata,
        vnetConfig: { vnetId, subnetId, autoAssignIp: true },
      };
      await this.clusterRepository.save(cluster);
    } catch (error) {
      const left = await this.ownNetwork!.remove(cluster);
      await this.clusterRepository.delete(cluster.id);
      throw new BadRequestException(
        `The private network of the cluster was not created: ${(error as Error).message}${stillThere(left)}`,
      );
    }
  }

  /** Whether this provider leaves Flui to build the private network. */
  private buildsItsOwnNetwork(provider: CloudProvider): boolean {
    return !!this.capabilitiesFactory
      .getCapabilitiesService(provider)
      .getStaticCapabilities().supportsFluiManagedVNet;
  }

  /**
   * The subnet that means "this environment's own network".
   *
   * The control cluster's, not the oldest row in the table: Flui builds one
   * network per cluster on providers that offer none, so the oldest row can
   * belong to somebody else and every later cluster would be compared against
   * a stranger's provider to decide whether it is cross-provider.
   */
  private async environmentSubnet(): Promise<VNetSubnetEntity | null> {
    const control = await this.clusterRepository.findOne({
      where: liveControlWhere({ clusterType: ClusterType.CONTROL }),
      order: { createdAt: 'ASC' },
    });
    const declaredId = (
      control?.metadata as { vnetConfig?: { subnetId?: string } } | null
    )?.vnetConfig?.subnetId;
    if (declaredId) {
      const declared = await this.vnetSubnetRepository.findOne({
        where: { id: declaredId },
        relations: ['vnet'],
      });
      if (declared) return declared;
    }

    // Installations that predate the control recording its own network. Never a
    // Flui-built one: those belong to a single cluster by construction, so
    // treating one as the environment's network would attach the next cluster
    // to a network built for somebody else.
    const all = await this.vnetSubnetRepository.find({
      order: { createdAt: 'ASC' },
      relations: ['vnet'],
    });
    return (
      all.find(
        (s) => s.vnet?.implementation !== VNetImplementation.WIREGUARD,
      ) ?? null
    );
  }

  private async assertVnetServesRegion(dto: CreateClusterDto): Promise<void> {
    const { vnetId, subnetId } = dto.vnetConfig;
    const subnets = await this.vnetSubnetRepository.find({
      where: subnetId ? { id: subnetId, vnetId } : { vnetId },
    });
    const topology = this.capabilitiesFactory
      .getCapabilitiesService(dto.provider)
      .getStaticCapabilities().vnetTopology;
    const served = subnets.map((s) =>
      regionsServedByNetworkZone(topology, s.networkZone),
    );
    if (
      served.length === 0 ||
      served.some((regions) => !regions || regions.includes(dto.region))
    ) {
      return;
    }
    const reachable = [...new Set(served.flat())];
    throw new BadRequestException({
      code: 'VNET_REGION_MISMATCH',
      message:
        `The selected network does not reach region '${dto.region}': servers ` +
        `can join it only from ${reachable.join(', ') || 'no region'}. ` +
        `Choose a network in ${dto.region} or create one there.`,
      details: { vnetId, subnetId, region: dto.region, reachable },
    });
  }

  private async enforceProviderPolicies(
    dto: CreateClusterDto,
    clusterType: ClusterType,
    hasUsableSubnet: boolean,
  ): Promise<void> {
    // Policy first: when cross-provider is banned outright, VNET_REQUIRED would
    // send the user off to create a VNet only to hit the real block afterwards.
    await this.assertWorkloadProviderMatchesControl(dto, clusterType);

    const capabilities = this.capabilitiesFactory
      .getCapabilitiesService(dto.provider)
      .getStaticCapabilities();

    if (capabilities.vnetRequired && !dto.vnetConfig && !hasUsableSubnet) {
      throw new BadRequestException({
        code: 'VNET_REQUIRED',
        message: `Provider '${dto.provider}' requires a VNet/Subnet, but none was supplied or registered.`,
        details: { provider: dto.provider },
      });
    }
  }

  /**
   * Whether the management overlay can carry traffic between this control
   * cluster and a workload on another provider.
   *
   * Members dial out and hold the tunnel open, so the only thing the control
   * must have is an address they can dial. Deliberately not a check that the
   * tunnel is *already* up: at creation time the workload does not exist yet,
   * and refusing to create it because its own tunnel is missing would be
   * circular.
   */
  private overlayCanBridge(control: ClusterEntity): boolean {
    if (!managementNetworkOn()) return false;
    return !!this.managementAddress.publicAddressOf(control);
  }

  /**
   * Whether a workload cluster on this provider can join this installation
   * now — the same answer creation enforces, readable before a person has
   * filled in a whole form to hear it.
   */
  async workloadProviderVerdict(
    provider: string,
  ): Promise<WorkloadProviderVerdict> {
    const control = await this.clusterRepository.findOne({
      where: liveControlWhere(),
      order: LIVE_CONTROL_ORDER,
    });
    const overlayEnabled = managementNetworkOn();
    const envSubnet = await this.environmentSubnet();
    const base = {
      provider,
      controlProvider: control?.provider ?? null,
      overlayEnabled,
      environmentNetwork:
        envSubnet && envSubnet.vnet?.provider === provider
          ? { name: envSubnet.vnet.name, ipRange: envSubnet.ipRange }
          : null,
    };
    if (isUnofferedProvider(provider)) {
      return {
        ...base,
        allowed: false,
        reason: providerNotOfferedReason(provider),
      };
    }
    if (!control || control.provider === provider) {
      return { ...base, allowed: true, reason: null };
    }

    // The question is whether these two can reach each other privately, not
    // what provider the control runs on: a control with a reachable public
    // address can be dialled by members over the overlay, and everything after
    // that — addresses, keys, firewall openings — is reconciled.
    const controlAllowsCross = this.capabilitiesFactory
      .getCapabilitiesService(control.provider as CloudProvider)
      .getStaticCapabilities().crossClusterAllowed;
    if (controlAllowsCross) {
      return { ...base, allowed: true, reason: null };
    }
    if (this.overlayCanBridge(control)) {
      return { ...base, allowed: true, reason: null };
    }
    return {
      ...base,
      allowed: false,
      reason:
        `A workload cluster on ${provider} cannot reach this installation's ` +
        `control cluster on ${control.provider}: there is no private path ` +
        `between the two providers. The Flui management overlay provides one ` +
        `once it is switched on (\`flui env overlay enable\`) for a control ` +
        `cluster with a reachable address.`,
    };
  }

  private async assertWorkloadProviderMatchesControl(
    dto: CreateClusterDto,
    clusterType: ClusterType,
  ): Promise<void> {
    if (clusterType !== ClusterType.WORKLOAD) {
      return;
    }
    const verdict = await this.workloadProviderVerdict(dto.provider);
    if (isUnofferedProvider(dto.provider)) {
      throw new BadRequestException({
        code: PROVIDER_NOT_OFFERED,
        message: verdict.reason,
      });
    }
    if (verdict.allowed) {
      if (verdict.controlProvider && verdict.controlProvider !== dto.provider) {
        this.logger.log(
          `[cross-provider] ${dto.provider} workload under a ${verdict.controlProvider} ` +
            `control: allowed`,
        );
      }
      return;
    }
    const control = await this.clusterRepository.findOne({
      where: liveControlWhere(),
      order: LIVE_CONTROL_ORDER,
    });

    throw new BadRequestException({
      code: 'CROSS_PROVIDER_NOT_ALLOWED',
      message:
        `Workload provider '${dto.provider}' does not match the control cluster ` +
        `provider '${verdict.controlProvider}', and no private path between them is ` +
        `available. Switch the Flui network on (\`flui env overlay enable\`) on an ` +
        `installation whose control cluster has a reachable address.`,
      details: {
        workloadProvider: dto.provider,
        controlProvider: verdict.controlProvider,
        overlayEnabled: verdict.overlayEnabled,
        controlReachableAt: control
          ? (this.managementAddress.publicAddressOf(control) ?? null)
          : null,
      },
    });
  }
}

/**
 * A workload cluster on a server the operator owns names the server, and
 * starts with that one machine: there is nothing to buy workers from, and the
 * API reaches the node on port 22 with its own certificates once the install
 * command has run there.
 */
export function assertOwnedHost(
  dto: CreateClusterDto,
  clusterType: ClusterType,
): void {
  if (dto.provider !== CloudProvider.BYOS) return;
  if (clusterType !== ClusterType.WORKLOAD) return;
  const byos = (dto.metadata as { byos?: { host?: unknown; port?: unknown } })
    ?.byos;
  const host = typeof byos?.host === 'string' ? byos.host.trim() : '';
  if (!host || /\s/.test(host)) {
    throw new BadRequestException({
      code: 'BYOS_HOST_REQUIRED',
      message:
        'A cluster on your own server needs the address of that server (metadata.byos.host).',
    });
  }
  if (byos?.port !== undefined && Number(byos.port) !== 22) {
    throw new BadRequestException({
      code: 'BYOS_SSH_PORT_UNSUPPORTED',
      message:
        'Flui reaches the machines of a workload cluster on SSH port 22. Another port is supported only for a control cluster created with `flui env create --host`.',
    });
  }
  if ((dto.workerCount ?? 0) > 0) {
    throw new BadRequestException({
      code: 'BYOS_WORKERS_NOT_BOUGHT',
      message:
        'A cluster on your own servers starts with one machine. Add the others with `flui node connect --cluster <name> --host <address>` once it is ready.',
    });
  }
}

export interface WorkloadProviderVerdict {
  provider: string;
  allowed: boolean;
  controlProvider: string | null;
  overlayEnabled: boolean;
  reason: string | null;
  environmentNetwork: { name: string; ipRange: string } | null;
}

const stillThere = (network: string | null | undefined) =>
  network
    ? `. The network ${network} is still there: remove it from Networks.`
    : '';
