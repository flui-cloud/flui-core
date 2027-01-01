import { nameServersOf } from '../utils/name-servers.core';
import { serverIsolationChoice } from '../../../node-maintenance/server-isolation.core';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { ConfigService } from '@nestjs/config';
import {
  ClusterEntity,
  ClusterStatus,
  ClusterType,
  isControlClusterType,
} from '../entities/cluster.entity';
import {
  ClusterNodeEntity,
  NodeType,
  NodeStatus,
} from '../entities/cluster-node.entity';
import {
  haRoleMetadata,
  HaNodeRole,
  k3sRoleOf,
  serverJoinRefusal,
} from '../utils/ha-node-role';
import {
  HostFirewallBoot,
  K3sMasterConfig,
  K3sScriptService,
} from './k3s-script.service';
import { calculateOperationProgressFromSaved } from '../../operations/helpers/operation-steps.helper';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { CloudProvider } from 'src/modules/providers/enums/cloud-provider.enum';
import { ProviderFactory } from 'src/modules/providers';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
  CreateServerOperationMetadata,
} from '../../servers/entities/infrastructure-operations.entity';
import { CreateServerJobData } from '../../servers/services/servers.service';
import { CreateServerDto } from '../../servers/dto/create-server.dto';
import { ServerRefused } from '../../servers/utils/refused-server';
import { LabelService } from '../../../common/services/label.service';
import { AccessService } from 'src/modules/access/services/access.service';
import { SSHKeyGeneratorService } from 'src/modules/access/services/ssh-key-generator.service';
import { CAManagerService } from 'src/modules/access/services/ca-manager.service';
import { CertificateSignerService } from 'src/modules/access/services/certificate-signer.service';
import { SubnetsService } from '../../vnets/services/subnets.service';
import { VNetsService } from '../../vnets/services/vnets.service';
import { NativeSSHConnectionService } from 'src/modules/terminal/services/native-ssh-connection.service';
import { CapabilitiesProviderFactory } from 'src/modules/providers/core/factories/capabilities-provider.factory';
import { NodeTopology } from 'src/modules/providers/core/node-topology';
import { DEFAULT_INTERNAL_CIDRS } from 'src/modules/providers/core/firewall/nftables-ruleset';
import { getFirewallRulesForClusterType } from '../../firewalls/templates/firewall-rules.template';
import { InstallLogService } from '../../operations/services/install-log.service';
import { KubernetesService } from '../../shared/services/kubernetes.service';
import { ManagementAddressResolver } from '../../shared/services/management-address.resolver';
import { WireGuardPeerService } from '../../networking/services/wireguard-peer.service';
import { BootstrapPeer } from '../../networking/wireguard-config';
import {
  SEEN_AT_LINE,
  controlSeenAt,
  dialedAt,
  readSeenAt,
} from '../../networking/control-seen-at';
import { kubeconfigAt } from '../../networking/kubeconfig-demotion';
import { cidrContains } from '../../networking/wireguard-address-pool';
import { VNetSubnetEntity } from '../../vnets/entities/vnet-subnet.entity';
import { BillingIntervalsService } from './billing-intervals.service';
import { VolumeBillableKind } from '../entities/volume-billable-interval.entity';
import { NodePriceService } from './node-price.service';
import { ByosMasterInstallService } from './byos-master-install.service';
import { ClusterFirewallIntegrationService } from './cluster-firewall-integration.service';
import { BYOS_INSTALL_LOG } from '../utils/byos-install.util';
import * as crypto from 'node:crypto';
import {
  apiRunsInCluster,
  installLogTarget,
} from '../utils/install-log-target.util';
import { managementNetworkOn } from '../../networking/management-network.state';
import { publicObservabilityIngestOpen } from '../../networking/observability-ingest';
import { readFluiAccessSources } from './flui-access.reconciler';
import { PlannedServer } from '../utils/ha-creation-plan.core';
import {
  certificateLease,
  NodeCredentials,
} from '../utils/node-credentials.util';
import {
  encryptsSecrets,
  NODE_ARGS_ANNOTATION,
} from '../utils/secrets-encryption.util';
import { JoinTokens, joinTokensOf } from '../utils/join-tokens.util';
import { liveControlWhere } from '../utils/live-control-cluster.util';
import {
  CreationCancelled,
  endTogether,
  stopIfDestroyed,
} from '../utils/cluster-lifecycle.util';
import {
  CLOUD_INIT_LOG,
  InstallCheck,
  InstallStopped,
  firstServerCheckScript,
  platformInstallState,
  MAX_INSTALL_RERUNS,
  NodeNotReady,
  readInstallCheck,
  resumeInstallScript,
} from '../utils/node-install.util';
import { answerWithin } from '../../shared/utils/with-timeout.util';
import {
  FIRST_SERVER_LIMIT_MS,
  LATER_SERVER_LIMIT_MS,
  INSTALL_COMMAND_LIMIT_MS,
  JOIN_LIMIT_MS,
  SERVER_PURCHASE_LIMIT_MS,
  WORKERS_AT_ONCE,
} from '../utils/creation-time-limits.util';

const SERVER_LABEL_WAIT_MS = 120_000;
const NODE_ANSWER_LIMIT_MS = 8_000;
const SERVER_LABEL_POLL_MS = 5_000;

function installingAgain(serverName: string, install: InstallCheck): string {
  return (
    `${serverName} stopped installing: ${install.reason}. ` +
    `Installing it again, attempt ${install.run} of ${MAX_INSTALL_RERUNS + 1}...`
  );
}

function labelsOf(node: {
  metadata?: { labels?: Record<string, string> };
}): Record<string, string> {
  return node?.metadata?.labels ?? {};
}

/** Shared storage for a new worker; one bought to join later learns the master's address with the join details. */
function workerSharedStorageOf(
  cluster: ClusterEntity,
  joinLater: boolean,
): { enabled: boolean; masterPrivateIp?: string } | undefined {
  if (cluster.sharedStorageEnabled === false) return undefined;
  if (!cluster.masterPrivateIp && !joinLater) return undefined;
  return {
    enabled: true,
    masterPrivateIp: cluster.masterPrivateIp ?? undefined,
  };
}

function workerNodeMetadata(
  index: number,
  haRole: HaNodeRole | null,
  joinLater: boolean,
  temporary: boolean,
): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    workerIndex: index,
    ...haRoleMetadata(haRole),
  };
  if (joinLater) metadata.joinLater = true;
  if (temporary) metadata.temporary = true;
  return metadata;
}

interface WorkerNodeOptions {
  providerFirewallIds?: string[];
  serverType?: string | null;
  region?: string | null;
  haRole?: HaNodeRole | null;
  captureInstallLog?: boolean;
  /** Bought with the cluster: prepares itself and waits to be told where to join. */
  joinLater?: boolean;
  temporary?: boolean;
}

/** Within the longest a certificate may live, which a CA rotation waits out. */
const NODE_CERTIFICATE_SECONDS = 15 * 60;

@Injectable()
export class ClusterOrchestrationService {
  private readonly logger = new Logger(ClusterOrchestrationService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    @InjectRepository(ClusterNodeEntity)
    private readonly nodeRepository: Repository<ClusterNodeEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operationRepository: Repository<InfrastructureOperationEntity>,
    @InjectRepository(VNetSubnetEntity)
    private readonly vnetSubnetRepository: Repository<VNetSubnetEntity>,
    @InjectQueue('infrastructure') private readonly infrastructureQueue: Queue,
    private readonly k3sScriptService: K3sScriptService,
    private readonly encryptionService: EncryptionService,
    private readonly providerFactory: ProviderFactory,
    private readonly labelService: LabelService,
    private readonly accessService: AccessService,
    private readonly keyGenerator: SSHKeyGeneratorService,
    private readonly caManager: CAManagerService,
    private readonly subnetsService: SubnetsService,
    private readonly vnetsService: VNetsService,
    private readonly configService: ConfigService,
    private readonly nativeSsh: NativeSSHConnectionService,
    private readonly kubernetesService: KubernetesService,
    private readonly billingIntervals: BillingIntervalsService,
    private readonly nodePriceService: NodePriceService,
    private readonly installLogService: InstallLogService,
    private readonly managementAddress: ManagementAddressResolver,
    private readonly wgPeers: WireGuardPeerService,
    private readonly capabilitiesFactory: CapabilitiesProviderFactory,
    private readonly certificateSigner: CertificateSignerService,
    private readonly byosMasterInstall: ByosMasterInstallService,
    private readonly clusterFirewall: ClusterFirewallIntegrationService,
  ) {}

  /**
   * Create master node for the cluster
   */
  /** `location` pins the server to one zone of the cluster's region; the region otherwise. */
  async createMasterNode(
    cluster: ClusterEntity,
    operationId: string,
    providerFirewallIds?: string[],
    location: string = cluster.region,
    onAddressed: () => void = () => undefined,
  ): Promise<ClusterNodeEntity> {
    this.logger.log(`Creating master node for cluster ${cluster.name}`);

    await this.updateOperationProgress(
      operationId,
      5,
      'Creating master node...',
    );

    // Decrypt K3s token
    const joinTokens = this.joinTokens(cluster, 'server');

    const { caPublicKey, caPrivateKey } = await this.loadCaKeyPair(
      isControlClusterType(cluster.clusterType),
    );

    const controlClusterIp = await this.resolveControlClusterIp(cluster);
    const topology = this.topologyOf(cluster.provider, location);

    // Create node record FIRST so we have the node.id for SERVER_ID in cloud-init
    const serverName = `${cluster.name}-master`;
    const node = await this.ensureNodeRecord(
      cluster,
      serverName,
      NodeType.MASTER,
      {},
      null,
      location,
    );

    // Resolve Flui shared storage config (NFS+fscache, see scaling doc §14).
    // Default: enabled for all cluster types. Volume attached to the master
    // hosts the NFS export; workers mount it via NFSv4 + fscache.
    const sharedStorageEnabled = cluster.sharedStorageEnabled !== false;
    const sharedStorageVolumeSizeGb = cluster.sharedStorageVolumeSizeGb ?? 20;
    const sharedStoragePrivateNetworks = sharedStorageEnabled
      ? await this.privateNetworksOf(cluster)
      : [];

    // Generate master init script WITH serverId (node.id from database)
    // Reserved before the machine boots so the address can go into the API
    // server certificate as a SAN from the start. A failure here must not stop
    // a cluster from being created: without the SAN the overlay simply costs a
    // certificate regeneration later, which is worse than a missing tunnel but
    // far better than no cluster.
    const overlay = await this.overlayPlanFor(cluster, node.id);
    const wgControl = overlay.control;

    const hostFirewall = await this.hostFirewallAtBoot(cluster, [
      controlClusterIp,
    ]);

    const masterConfig: K3sMasterConfig = {
      serverId: node.id, // IMPORTANT: Pass database node ID for observability metrics
      hostFirewall,
      fluiAccessSources: await this.fluiAccessSourcesNow(),
      wgAddress: overlay.address,
      wgControl,
      wgMode: overlay.mode,
      wgPeers: overlay.peers,
      // In a Flui-built network the node's private address is the one on the
      // tunnel, and it has to be told: the bootstrap deliberately refuses to
      // detect it, because an overlay that only reaches the control cluster
      // would otherwise be mistaken for a network the nodes share.
      privateIp: overlay.mode === 'mesh' ? overlay.address : undefined,
      clusterId: cluster.id,
      clusterName: cluster.name,
      ...joinTokens,
      serverIsolation: serverIsolationChoice(cluster.metadata),
      nameServers: nameServersOf(cluster.metadata),
      k3sVersion: cluster.k3sVersion,
      instanceId: serverName,
      instanceName: serverName,
      provider: cluster.provider,
      topology,
      caPublicKey,
      caPrivateKey,
      deployObservabilityStack: isControlClusterType(cluster.clusterType),
      // Multi-cluster observability
      controlClusterIp,
      deployMonitoringAgent:
        cluster.clusterType === ClusterType.WORKLOAD && !!controlClusterIp,
      sharedStorage: sharedStorageEnabled
        ? {
            enabled: true,
            volumeSizeGb: sharedStorageVolumeSizeGb,
            privateNetworks: sharedStoragePrivateNetworks,
          }
        : undefined,
    };

    if (cluster.provider === CloudProvider.BYOS) {
      return this.installByosMaster(
        cluster,
        node,
        masterConfig,
        overlay.address,
        operationId,
      );
    }

    const bootstrapKey = await this.ensureBootstrapKey(cluster, 'master');
    const savedBootstrapKey = { id: bootstrapKey.id };

    const masterProviderService = this.providerFactory.getProvider(
      cluster.provider as CloudProvider,
    );
    const supportsSSHRegistry =
      typeof masterProviderService.createSSHKey === 'function';

    // The key is registered with the provider where it keeps one: some hand a
    // root password out without a key, and a rescue system takes it as the way
    // in. It is never written to the node; Flui reaches it with certificates.
    let localSSHKeyIds: string[] = [];
    if (supportsSSHRegistry) {
      localSSHKeyIds = [savedBootstrapKey.id];
      this.logger.log(
        `Bootstrap key ${savedBootstrapKey.id} will be registered with ${cluster.provider}`,
      );
    }

    const finalMasterScript =
      await this.k3sScriptService.generateMasterScript(masterConfig);

    // Generate labels for cluster master node
    const labels = this.labelService.generateServerLabels({
      resourceType: 'cluster-node',
      clusterId: cluster.id,
      clusterName: cluster.name,
      nodeId: node.id,
      nodeType: 'master',
      environment: 'production',
    });

    // Create server via queue (same pattern as ServersService)
    const serverUuid = crypto.randomUUID();

    // Create operation record for server creation
    const serverOperation = this.operationRepository.create({
      operationType: OperationType.CREATE_SERVER,
      resourceType: 'server',
      resourceName: serverName,
      resourceId: serverName,
      status: OperationStatus.PENDING,
      progress: 0,
      provider: cluster.provider as CloudProvider,
      metadata: {
        serverConfig: {
          name: serverName,
          provider: cluster.provider as CloudProvider,
          server_type: cluster.nodeSize,
          location,
          region: cluster.region,
          size: cluster.nodeSize,
          image: cluster.image || 'ubuntu-22.04',
          sshKeys: [savedBootstrapKey.id],
          labels: labels,
        } as CreateServerDto,
        serverName,
        clusterId: cluster.id,
        clusterName: cluster.name,
        nodeType: 'master',
      } as CreateServerOperationMetadata,
    });
    const savedServerOperation =
      await this.operationRepository.save(serverOperation);

    const providerNetworkIds = await this.resolveProviderNetworkIds(cluster);

    const createServerJobData: CreateServerJobData = {
      operationId: savedServerOperation.id,
      config: {
        name: serverName,
        provider: cluster.provider as CloudProvider,
        server_type: cluster.nodeSize,
        image: cluster.image || 'ubuntu-24.04',
        location,
        ssh_keys: localSSHKeyIds.length > 0 ? localSSHKeyIds : undefined,
        user_data: finalMasterScript,
        cluster_name: cluster.name,
        environment: 'production',
        uuid: serverUuid,
        labels: labels,
        firewalls:
          providerFirewallIds && providerFirewallIds.length > 0
            ? providerFirewallIds
            : undefined, // Attach firewalls if provided
        diskSizeGb: cluster.diskSizeGb,
        networks: providerNetworkIds,
        attachedVolumes: sharedStorageEnabled
          ? [
              {
                name: `${cluster.name}-flui-shared`,
                sizeGb: sharedStorageVolumeSizeGb,
                labels,
              },
            ]
          : undefined,
      },
    };

    if (providerFirewallIds && providerFirewallIds.length > 0) {
      this.logger.log(
        `Attaching ${providerFirewallIds.length} firewall(s) to master node ${serverName}`,
      );
    }
    if (providerNetworkIds && providerNetworkIds.length > 0) {
      this.logger.log(
        `Attaching master node ${serverName} to provider network(s) ${providerNetworkIds.join(', ')} at creation`,
      );
    }

    await this.infrastructureQueue.add('create-server', createServerJobData, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
    });

    // Wait for server creation to complete
    this.logger.log(
      `[createMasterNode] Queued create-server job for ${serverName} (operationId: ${createServerJobData.operationId}), waiting...`,
    );
    await this.waitForOperation(
      createServerJobData.operationId,
      SERVER_PURCHASE_LIMIT_MS,
    );
    this.logger.log(
      `[createMasterNode] Server operation completed for ${serverName}`,
    );

    if (sharedStorageEnabled) {
      const completedOp = await this.operationRepository.findOne({
        where: { id: createServerJobData.operationId },
      });
      const attachedVolumes = (completedOp?.metadata as any)
        ?.attachedVolumes as
        | Array<{ volumeId: string; sizeGb?: number }>
        | undefined;
      const sharedVolume = attachedVolumes?.[0];
      if (sharedVolume?.volumeId) {
        cluster.sharedStorageVolumeId = sharedVolume.volumeId;
        cluster.sharedStorageVolumeSizeGb =
          sharedVolume.sizeGb ?? sharedStorageVolumeSizeGb;
        await this.clusterRepository.save(cluster);
        this.logger.log(
          `[createMasterNode] Persisted sharedStorageVolumeId=${sharedVolume.volumeId} (${cluster.sharedStorageVolumeSizeGb} GB) on cluster ${cluster.id}`,
        );
        await this.billingIntervals.openVolumeInterval({
          clusterId: cluster.id,
          volumeProviderId: sharedVolume.volumeId,
          provider: cluster.provider,
          region: cluster.region,
          kind: VolumeBillableKind.SHARED_STORAGE,
          sizeGb: cluster.sharedStorageVolumeSizeGb,
        });
      } else {
        this.logger.warn(
          `[createMasterNode] sharedStorageEnabled but no attachedVolumes in operation ${createServerJobData.operationId} metadata — sharedStorageVolumeId left empty`,
        );
      }
    }

    // Get server details from provider
    const providerService = this.providerFactory.getProvider(
      cluster.provider as CloudProvider,
    );
    this.logger.log(
      `[createMasterNode] Listing servers to find ${serverName}...`,
    );
    const servers = await providerService.listServersAsDto();
    this.logger.log(
      `[createMasterNode] Provider returned ${servers.length} servers`,
    );
    const masterServer = servers.find((s) => s.name === serverName);

    if (!masterServer) {
      const names = servers.map((s) => s.name).join(', ');
      throw new Error(
        `Master server "${serverName}" not found after creation. Available servers: [${names}]`,
      );
    }

    this.logger.log(
      `[createMasterNode] Found master server: id=${masterServer.id} ip=${masterServer.public_ip ?? masterServer.private_ip} status=${masterServer.status}`,
    );

    // Update node with server info
    node.providerResourceId = masterServer.id;
    node.ipAddress = masterServer.public_ip || masterServer.private_ip;
    // In a Flui-built network the provider assigns no private address: the
    // node's is the one reserved on the tunnel. Everything downstream — the
    // address workers join at, the kubeconfig, the VNet attachment — reads it
    // from here, so recording it once is what keeps them agreeing.
    node.privateIp = masterServer.private_ip ?? overlay.address ?? null;
    node.status = NodeStatus.JOINING;
    node.hourlyPriceEur = await this.nodePriceService.resolveHourlyEur(
      cluster.provider,
      node.serverType,
      masterServer.location ?? cluster.region,
    );
    if (!cluster.metadata?.vnetConfig && node.privateIp) {
      await this.adoptVNetFromAddress(cluster, node.privateIp);
    }
    if (cluster.metadata?.vnetConfig) {
      node.subnetId = cluster.metadata.vnetConfig.subnetId ?? null;
      node.metadata = {
        ...node.metadata,
        vnetAttachment: {
          vnetId: cluster.metadata.vnetConfig.vnetId,
          subnetId: cluster.metadata.vnetConfig.subnetId,
          privateIp: node.privateIp ?? null,
          attachedAt: new Date().toISOString(),
          source: 'create-time',
        },
      };
    }
    await this.nodeRepository.save(node);

    await this.billingIntervals.openNodeInterval({
      clusterId: cluster.id,
      nodeId: node.id,
      serverName: node.serverName,
      providerResourceId: node.providerResourceId,
      provider: cluster.provider,
      region: cluster.region,
      location: masterServer.location,
      serverType: cluster.nodeSize,
      diskGb: cluster.diskSizeGb,
      nodeType: node.nodeType,
    });

    if (cluster.metadata?.vnetConfig) {
      if (!masterServer.private_ip) {
        throw new Error(
          `Master node ${serverName} has no private IP after VNet attachment — cannot proceed (network=${cluster.metadata.vnetConfig.vnetId})`,
        );
      }
      this.logger.log(
        `Master node ${serverName} attached to VNet at create — privateIp=${masterServer.private_ip}`,
      );
      await this.updateOperationProgress(
        operationId,
        25,
        'Master node attached to VNet',
      );
    }

    onAddressed();
    return this.finishMaster(cluster, node, operationId);
  }

  /** From a master machine that exists to a cluster with its kubeconfig: the same for a bought server and one the operator owns. */
  private async finishMaster(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
    operationId: string,
  ): Promise<ClusterNodeEntity> {
    const installLog = this.installLogOf(cluster);
    await this.updateOperationProgress(
      operationId,
      30,
      'Master node created, waiting for K3s to be ready...',
    );

    // No pre-wait: fetchKubeconfigFromMaster polls until the file exists, so the
    // kubeconfig appearing IS the readiness signal.

    // Fetch kubeconfig from master via SSH. The server host
    // baked into the kubeconfig is normally the master's private VNet IP, but a
    // workload that does NOT share a private network with the control cluster
    // (typical cross-provider case) is unreachable there — the API server must
    // then be addressed on the master's public IP (the firewall opens 6443 to
    // the control's public IP; see CrossProviderFirewallService).
    const serverIp = await this.resolveKubeconfigServerIp(cluster, node);
    this.logger.log(
      `[createMasterNode] Fetching kubeconfig from master ${node.ipAddress} via SSH with a certificate; kubeconfig server=${serverIp}`,
    );
    const masterAccess = this.nodeCredentials(node.ipAddress);
    let waitingFor = 'Waiting for K3s to write its kubeconfig...';
    let kubeconfig: string;
    try {
      kubeconfig = await this.fetchKubeconfigFromMaster(
        node.ipAddress,
        masterAccess,
        serverIp,
        // Paced against how long a bootstrap actually takes, not against the
        // 15-min deadline: the deadline is the give-up point, and pacing to it
        // would crawl to a tenth of the bar on a healthy boot. A node that runs
        // long parks at the ceiling rather than pretending to still be moving.
        async (elapsedMs) => {
          const install = await this.resumeStoppedInstall(
            cluster,
            node,
            node.ipAddress,
            masterAccess,
          );
          if (install?.outcome === 'has-k3s') {
            throw new InstallStopped(node.serverName, install);
          }
          if (install?.outcome === 'restarted') {
            waitingFor = installingAgain(node.serverName, install);
          }
          const ratio = Math.min(
            elapsedMs / ClusterOrchestrationService.KUBECONFIG_TYPICAL_WAIT_MS,
            1,
          );
          await this.updateOperationProgress(
            operationId,
            30 + Math.round(ratio * 65),
            waitingFor,
          );
        },
        () =>
          this.tailInstallLog(
            operationId,
            cluster.id,
            node.ipAddress,
            masterAccess,
            installLog,
          ),
      );
    } catch (err) {
      // One more pull past the last tick: the loop's own tail attempt trails
      // the outcome it rides alongside by up to KUBECONFIG_FETCH_INTERVAL_MS,
      // and the last few seconds before a failure are usually the ones that
      // explain it.
      await this.tailInstallLog(
        operationId,
        cluster.id,
        node.ipAddress,
        masterAccess,
        installLog,
      );
      if (err instanceof CreationCancelled || err instanceof InstallStopped) {
        throw err;
      }
      this.logger.error(
        `[createMasterNode] Failed to fetch kubeconfig from ${node.ipAddress}: ${err.message}`,
        err.stack,
      );
      throw await this.explainedByConsole(cluster, node, err);
    }
    // Same catch-up on the success path — the kubeconfig write and the log
    // tail are two independent SSH calls, so success here doesn't guarantee
    // the tail already captured everything up to this instant.
    await this.tailInstallLog(
      operationId,
      cluster.id,
      node.ipAddress,
      masterAccess,
      installLog,
    );
    this.logger.log(
      `[createMasterNode] Kubeconfig fetched (${kubeconfig.length} bytes), encrypting and storing...`,
    );
    cluster.kubeconfigEncrypted = this.encryptionService.encrypt(kubeconfig);
    await this.learnControlSeenAt(cluster, node, masterAccess);

    // Update cluster with master info
    cluster.masterNodeId = node.id;
    cluster.masterIpAddress = node.ipAddress;
    cluster.masterPrivateIp = node.privateIp ?? null;
    await this.clusterRepository.save(cluster);
    this.logger.log(
      `[createMasterNode] Cluster updated: masterIp=${cluster.masterIpAddress} masterPrivateIp=${cluster.masterPrivateIp ?? 'none'} masterNodeId=${cluster.masterNodeId}`,
    );

    if (cluster.provider === CloudProvider.BYOS) {
      await this.byosMasterInstall.forget(node);
    }

    // Mark node as ready
    node.status = NodeStatus.READY;
    await this.nodeRepository.save(node);

    await this.updateOperationProgress(operationId, 100, 'Master node ready');
    this.logger.log(
      `[createMasterNode] ✅ Master node ${node.serverName} fully ready`,
    );

    return node;
  }

  private async learnControlSeenAt(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
    access: NodeCredentials,
  ): Promise<void> {
    const said = await this.execOnNode(
      node.ipAddress,
      access,
      SEEN_AT_LINE,
      20000,
    ).catch(() => '');
    const seenAt = readSeenAt(said, node);
    if (!seenAt) return;
    this.logger.log(
      `[createMasterNode] ${node.serverName} sees Flui on ${seenAt}`,
    );
    cluster.metadata = { ...cluster.metadata, controlSeenAt: seenAt };
  }

  /**
   * The master of a cluster on the operator's own machine: nothing is bought,
   * and once it trusts Flui's CA everything continues as for any master.
   */
  private async installByosMaster(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
    masterConfig: K3sMasterConfig,
    overlayAddress: string | undefined,
    operationId: string,
  ): Promise<ClusterNodeEntity> {
    const byos = (cluster.metadata as { byos?: { host?: string } } | null)
      ?.byos;
    const host = byos?.host?.trim();
    if (!host) {
      throw new Error(
        `Cluster ${cluster.name} names no machine to install on (metadata.byos.host).`,
      );
    }

    node.providerResourceId = host;
    node.ipAddress = host;
    node.privateIp = overlayAddress ?? null;
    node.status = NodeStatus.JOINING;
    node.serverType = null;
    node.hourlyPriceEur = null;
    node.metadata = {
      ...node.metadata,
      externallyManaged: true,
      byos: { host, port: 22, user: 'root' },
    };
    if (cluster.metadata?.vnetConfig) {
      node.subnetId = cluster.metadata.vnetConfig.subnetId ?? null;
      node.metadata = {
        ...node.metadata,
        vnetAttachment: {
          vnetId: cluster.metadata.vnetConfig.vnetId,
          subnetId: cluster.metadata.vnetConfig.subnetId,
          privateIp: node.privateIp,
          attachedAt: new Date().toISOString(),
          source: 'create-time',
        },
      };
    }
    await this.nodeRepository.save(node);

    await this.byosMasterInstall.prepare(
      node,
      await this.k3sScriptService.generateMasterScript(masterConfig),
    );
    await this.awaitByosInstallFetched(cluster, node, host, operationId);

    const current =
      (await this.nodeRepository.findOne({ where: { id: node.id } })) ?? node;
    await this.billingIntervals.openNodeInterval({
      clusterId: cluster.id,
      nodeId: current.id,
      serverName: current.serverName,
      providerResourceId: host,
      provider: cluster.provider,
      region: cluster.region,
      serverType: cluster.nodeSize,
      nodeType: current.nodeType,
    });
    return this.finishMaster(cluster, current, operationId);
  }

  /** How long the operator has to run the install command once the cluster is created. */
  private static readonly BYOS_INSTALL_WAIT_MS = INSTALL_COMMAND_LIMIT_MS;
  private static readonly BYOS_INSTALL_POLL_MS = 5000;

  private async awaitByosInstallFetched(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
    host: string,
    operationId: string,
  ): Promise<void> {
    const deadline =
      Date.now() + ClusterOrchestrationService.BYOS_INSTALL_WAIT_MS;
    await this.updateOperationProgress(
      operationId,
      10,
      `Waiting for the install command to run on ${host} ` +
        `(\`flui cluster install-command ${cluster.name}\` prints it, ` +
        `and so does the cluster's progress page in the dashboard)`,
      {
        awaitingInstallCommand: true,
        installCommandDeadline: new Date(deadline).toISOString(),
      },
    );
    while (Date.now() < deadline) {
      if (await this.byosMasterInstall.fetched(node.id)) {
        await this.updateOperationProgress(
          operationId,
          30,
          `${host} is installing`,
          { awaitingInstallCommand: false },
        );
        return;
      }
      await this.sleep(ClusterOrchestrationService.BYOS_INSTALL_POLL_MS);
    }
    throw new Error(
      `Nobody ran the install command on ${host} within ` +
        `${ClusterOrchestrationService.BYOS_INSTALL_WAIT_MS / 60000} minutes. ` +
        `Delete the cluster and create it again when the machine is ready.`,
    );
  }

  /**
   * Create worker nodes for the cluster
   */
  async createWorkerNodes(
    cluster: ClusterEntity,
    count: number,
    operationId: string,
    providerFirewallIds?: string[],
    serverType?: string | null,
    region?: string | null,
    haRole?: HaNodeRole | null,
    temporary = false,
  ): Promise<ClusterNodeEntity[]> {
    const role = haRole ? ` (${haRole})` : '';
    this.logger.log(
      `Creating ${count} worker nodes for cluster ${cluster.name}${role}`,
    );

    const joinTokens = this.joinTokens(cluster, k3sRoleOf(haRole ?? null));
    const workers: ClusterNodeEntity[] = [];

    const masterJoinIp = cluster.masterPrivateIp || cluster.masterIpAddress;
    if (!masterJoinIp) {
      throw new Error('Master IP address not set');
    }
    if (cluster.metadata?.vnetConfig && !cluster.masterPrivateIp) {
      throw new Error(
        `Cluster ${cluster.name} has a VNet but no masterPrivateIp — cannot join workers over VNet. Recreate the cluster so the master is provisioned with the VNet attached at create time.`,
      );
    }

    // Numbering continues from the fleet that is already there. Starting from
    // 1 every time makes the second purchase ask for a name the first one took,
    // which reuses that node's row and then asks the provider for a duplicate
    // server — harmless while a person adds workers by hand and rare, fatal on
    // a loop that adds them by itself. While the cluster is still being created
    // they are all this creation's: tried again, it takes back what it bought.
    const nextIndex =
      cluster.status === ClusterStatus.CREATING
        ? 1
        : await this.nextWorkerIndex(cluster);

    const batchSize = WORKERS_AT_ONCE;
    for (let i = 0; i < count; i += batchSize) {
      const batch = Math.min(batchSize, count - i);
      const batchPromises: Promise<ClusterNodeEntity>[] = [];

      for (let j = 0; j < batch; j++) {
        const workerIndex = nextIndex + i + j;
        batchPromises.push(
          this.createWorkerNode(
            cluster,
            workerIndex,
            joinTokens,
            masterJoinIp,
            operationId,
            {
              providerFirewallIds,
              serverType,
              region,
              haRole: haRole ?? null,
              temporary,
              // One log per operation: several workers booting at once would
              // interleave into the same stream at conflicting offsets.
              captureInstallLog: count === 1,
            },
          ),
        );
      }

      const batchWorkers = await endTogether(batchPromises);
      workers.push(...batchWorkers);

      await this.updateOperationProgress(
        operationId,
        Math.floor(((i + batch) / count) * 100),
        `Created ${i + batch}/${count} worker nodes`,
      );
    }

    return workers;
  }

  private joinTokens(
    cluster: ClusterEntity,
    role: 'agent' | 'server',
  ): JoinTokens {
    return joinTokensOf(cluster, role, (sealed) =>
      this.encryptionService.decrypt(sealed),
    );
  }

  /**
   * The bootstrap of a machine the operator joins to a cluster on their own
   * servers, so it joins the cluster's network the way a bought worker does.
   */
  async prepareByosWorker(
    cluster: ClusterEntity,
    serverName: string,
  ): Promise<{ node: ClusterNodeEntity; script: string }> {
    const masterIp = cluster.masterPrivateIp || cluster.masterIpAddress;
    if (!masterIp) {
      throw new Error(`Cluster ${cluster.name} has no master to join yet`);
    }
    const node = await this.ensureNodeRecord(
      cluster,
      serverName,
      NodeType.WORKER,
      { externallyManaged: true },
      null,
      null,
    );
    const controlClusterIp = await this.resolveWorkerObservabilityIp(cluster);
    const overlay = await this.overlayPlanFor(cluster, node.id);
    const script = await this.k3sScriptService.generateWorkerScript({
      serverId: node.id,
      fluiAccessSources: await this.fluiAccessSourcesNow(),
      hostFirewall: await this.hostFirewallAtBoot(cluster, [
        masterIp,
        controlClusterIp,
      ]),
      wgAddress: overlay.address,
      wgControl: overlay.control,
      wgMode: overlay.mode,
      wgPeers: overlay.peers,
      privateIp: overlay.mode === 'mesh' ? overlay.address : undefined,
      clusterId: cluster.id,
      clusterName: cluster.name,
      ...this.joinTokens(cluster, 'agent'),
      serverIsolation: serverIsolationChoice(cluster.metadata),
      nameServers: nameServersOf(cluster.metadata),
      masterIp,
      k3sRole: k3sRoleOf(null),
      joinLater: false,
      secretsEncryption: false,
      k3sVersion: cluster.k3sVersion,
      instanceId: serverName,
      instanceName: serverName,
      provider: cluster.provider,
      topology: null,
      caPublicKey: await this.caManager.nodeTrustKeys(),
      controlClusterIp,
    });
    node.privateIp = overlay.address ?? node.privateIp ?? null;
    node.serverType = null;
    node.hourlyPriceEur = null;
    node.status = NodeStatus.JOINING;
    await this.nodeRepository.save(node);
    return { node, script };
  }

  /** Mints the cluster's bootstrap key once, before several nodes are bought at the same time. */
  async prepareBootstrapKey(cluster: ClusterEntity): Promise<void> {
    await this.ensureBootstrapKey(cluster, 'master');
  }

  /** Buys one server with its cluster; it prepares itself and waits to be told where to join. */
  async buyWorkerToJoinLater(
    cluster: ClusterEntity,
    index: number,
    server: PlannedServer,
    operationId: string,
    providerFirewallIds: string[],
    haRole: HaNodeRole | null = 'server',
  ): Promise<ClusterNodeEntity> {
    return this.createWorkerNode(
      cluster,
      index,
      { k3sToken: '' },
      '',
      operationId,
      {
        providerFirewallIds,
        serverType: server.shape,
        region: server.zone,
        haRole,
        joinLater: true,
      },
    );
  }

  /**
   * Waits for a server told where to join to be part of the cluster. It
   * forgets where once it has read it, so `onRestart` tells it again.
   */
  async awaitServerJoin(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
    operationId: string,
    onRestart?: () => Promise<void>,
    {
      k3sRole = 'server',
      tailLog = false,
    }: { k3sRole?: 'server' | 'agent'; tailLog?: boolean } = {},
  ): Promise<ClusterNodeEntity> {
    return this.awaitJoin(cluster, node, k3sRole, operationId, {
      onRestart,
      tailLog,
    });
  }

  /**
   * Starts again, on the same server, an install that ended in error before
   * K3s was there. Throws with the server's own reason once it was run as many
   * times as it may be; null when there was nothing to do or nobody to ask.
   */
  private async resumeStoppedInstall(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
    host: string,
    access: NodeCredentials,
  ): Promise<InstallCheck | null> {
    // On a server of the person's own the script is gone once it has run.
    const ownServer = cluster.provider === CloudProvider.BYOS;
    let install: InstallCheck;
    try {
      await stopIfDestroyed(this.clusterRepository, cluster.id);
      if (ownServer) return null;
      install = readInstallCheck(
        await this.execOnNode(host, access, resumeInstallScript(), 20000),
      );
    } catch (err) {
      if (err instanceof CreationCancelled) throw err;
      this.logger.debug(
        `Could not ask ${node.serverName} about its install yet: ${err.message}`,
      );
      const reason = /permission denied/i.test(err.message)
        ? await this.stopReasonOnConsole(cluster, node)
        : null;
      if (reason) throw stoppedFor(node.serverName, reason);
      return null;
    }
    if (install.outcome === 'goes-on') return null;
    if (install.outcome === 'given-up') {
      throw new InstallStopped(node.serverName, install);
    }
    this.logger.warn(
      install.outcome === 'restarted'
        ? installingAgain(node.serverName, install)
        : `${node.serverName} stopped installing after K3s was there: ${install.reason}`,
    );
    return install;
  }

  /**
   * The first server goes on installing after K3s answers, while the others
   * join. When that stops, they wait for things that will never be there.
   */
  private async firstServerWatch(
    cluster: ClusterEntity,
  ): Promise<(() => Promise<void>) | null> {
    if (cluster.provider === CloudProvider.BYOS || !cluster.masterNodeId) {
      return null;
    }
    const first = await this.nodeRepository.findOne({
      where: { id: cluster.masterNodeId },
    });
    const host = first ? this.nodeSshHost(cluster, first) : null;
    if (!first || !host) return null;
    const access = this.nodeCredentials(host);
    let installed = false;
    return async () => {
      if (installed) return;
      const out = await this.execOnNode(
        host,
        access,
        firstServerCheckScript(),
        20000,
      ).catch(() => undefined);
      installed = platformInstallState(out) === 'installed';
      const check = readInstallCheck(out);
      if (check.outcome === 'has-k3s') {
        throw new InstallStopped(first.serverName, check);
      }
    };
  }

  /** How a node being created is reached over SSH, until it has joined. */
  nodeCredentials(host: string): NodeCredentials {
    return certificateLease(() =>
      this.certificateSigner.generateEphemeralCertificate(
        undefined,
        NODE_CERTIFICATE_SECONDS,
        { purpose: 'node creation', target: host },
      ),
    );
  }

  async execOnNode(
    host: string,
    credentials: NodeCredentials,
    command: string,
    timeoutMs: number,
  ): Promise<string> {
    const { privateKey, certificate } = await credentials();
    return this.nativeSsh.execCommand(
      host,
      'root',
      privateKey,
      command,
      timeoutMs,
      { certificate },
    );
  }

  async nextWorkerIndex(cluster: ClusterEntity): Promise<number> {
    const rows = await this.nodeRepository.find({
      where: { clusterId: cluster.id },
      select: ['serverName'],
    });
    const prefix = `${cluster.name}-worker-`;
    const highest = rows.reduce((peak, row) => {
      if (!row.serverName?.startsWith(prefix)) return peak;
      const index = Number(row.serverName.slice(prefix.length));
      return Number.isInteger(index) ? Math.max(peak, index) : peak;
    }, 0);
    return highest + 1;
  }

  /**
   * Create a single worker node
   */
  private async createWorkerNode(
    cluster: ClusterEntity,
    index: number,
    joinTokens: JoinTokens,
    masterIp: string,
    operationId: string,
    {
      providerFirewallIds,
      serverType,
      region,
      haRole = null,
      captureInstallLog = false,
      joinLater = false,
      temporary = false,
    }: WorkerNodeOptions = {},
  ): Promise<ClusterNodeEntity> {
    const serverName = `${cluster.name}-worker-${index}`;
    // Anywhere the cluster's private network reaches; the caller checked that.
    const location = region || cluster.region;
    const topology = this.topologyOf(cluster.provider, location);
    // A fleet stops being uniform the moment something chooses a shape per
    // node, so the shape travels with the request; the cluster's own size is
    // the default for every caller that never had one to give.
    const shape = serverType || cluster.nodeSize;
    this.logger.log(`Creating worker node: ${serverName}`);

    // Retrieve CA public key for injection into cloud-init
    // CA must be configured before cluster creation (validated in ClustersService)
    const caPublicKey = await this.caManager.nodeTrustKeys();
    this.logger.log(
      `CA public key retrieved for worker node ${serverName} cloud-init injection - ephemeral certificates enabled`,
    );

    // Create node record FIRST so we have the node.id for SERVER_ID in cloud-init
    const node = await this.ensureNodeRecord(
      cluster,
      serverName,
      NodeType.WORKER,
      workerNodeMetadata(index, haRole, joinLater, temporary),
      shape,
      location,
    );
    const k3sRole = k3sRoleOf(haRole);
    // A retried creation finds the machine it already bought waiting.
    if (joinLater && node.providerResourceId) return node;

    const controlClusterIp = await this.resolveWorkerObservabilityIp(cluster);

    // Resolve Flui shared storage config for the worker (NFS+fscache, §14).
    // Workers mount the master's NFS export and run cachefilesd. We need
    // master's private IP for the mount.
    const workerSharedStorage = workerSharedStorageOf(cluster, joinLater);

    const overlay = await this.overlayPlanFor(cluster, node.id);
    const overlayConfig = {
      wgAddress: overlay.address,
      wgControl: overlay.control,
      wgMode: overlay.mode,
      wgPeers: overlay.peers,
      privateIp: overlay.mode === 'mesh' ? overlay.address : undefined,
    };

    const hostFirewall = await this.hostFirewallAtBoot(cluster, [
      masterIp,
      controlClusterIp,
    ]);

    const secretsEncryption = await this.joiningServerEncrypts(
      cluster,
      k3sRole,
      joinLater,
    );

    // Generate worker init script WITH serverId (node.id from database)
    const workerScript = await this.k3sScriptService.generateWorkerScript({
      serverId: node.id, // IMPORTANT: Pass database node ID for observability metrics
      hostFirewall,
      fluiAccessSources: await this.fluiAccessSourcesNow(),
      ...overlayConfig,
      clusterId: cluster.id,
      clusterName: cluster.name,
      ...joinTokens,
      serverIsolation: serverIsolationChoice(cluster.metadata),
      nameServers: nameServersOf(cluster.metadata),
      masterIp,
      k3sRole,
      joinLater,
      secretsEncryption,
      k3sVersion: cluster.k3sVersion,
      instanceId: serverName,
      instanceName: serverName,
      provider: cluster.provider,
      topology,
      caPublicKey,
      // Multi-cluster observability
      controlClusterIp,
      sharedStorage: workerSharedStorage,
    });

    // Registered with the provider where it keeps keys, never written to the node.
    const bootstrapKey = await this.ensureBootstrapKey(cluster, 'worker');
    const savedBootstrapKey = { id: bootstrapKey.id };

    const workerProviderService = this.providerFactory.getProvider(
      cluster.provider as CloudProvider,
    );
    const workerSupportsSSHRegistry =
      typeof workerProviderService.createSSHKey === 'function';

    // Pass local key ID — ServersService will resolve it to the provider key ID during sync
    let workerLocalSSHKeyIds: string[] = [];
    if (workerSupportsSSHRegistry) {
      workerLocalSSHKeyIds = [savedBootstrapKey.id];
      this.logger.log(
        `Bootstrap key ${savedBootstrapKey.id} will be synced with ${cluster.provider} by ServersService (worker ${serverName})`,
      );
    }

    // Generate labels for cluster worker node
    const labels = this.labelService.generateServerLabels({
      resourceType: 'cluster-node',
      clusterId: cluster.id,
      clusterName: cluster.name,
      nodeId: node.id,
      nodeType: 'worker',
      environment: 'production',
    });

    // Create server via queue
    const serverUuid = crypto.randomUUID();

    // Create operation record for server creation
    const serverOperation = this.operationRepository.create({
      operationType: OperationType.CREATE_SERVER,
      resourceType: 'server',
      resourceName: serverName,
      resourceId: serverName,
      status: OperationStatus.PENDING,
      progress: 0,
      provider: cluster.provider as CloudProvider,
      metadata: {
        serverConfig: {
          name: serverName,
          provider: cluster.provider as CloudProvider,
          server_type: shape,
          location,
          region: location,
          size: shape,
          image: cluster.image || 'ubuntu-22.04',
          sshKeys: [savedBootstrapKey.id],
          labels: labels,
        } as CreateServerDto,
        serverName,
        clusterId: cluster.id,
        clusterName: cluster.name,
        nodeType: 'worker',
        workerIndex: index,
      } as CreateServerOperationMetadata,
    });
    const savedServerOperation =
      await this.operationRepository.save(serverOperation);

    const providerNetworkIds = await this.resolveProviderNetworkIds(cluster);

    const createServerJobData: CreateServerJobData = {
      operationId: savedServerOperation.id,
      config: {
        name: serverName,
        provider: cluster.provider as CloudProvider,
        server_type: shape,
        image: cluster.image || 'ubuntu-24.04',
        location,
        ssh_keys:
          workerLocalSSHKeyIds.length > 0 ? workerLocalSSHKeyIds : undefined,
        user_data: workerScript,
        cluster_name: cluster.name,
        environment: 'production',
        uuid: serverUuid,
        labels: labels,
        firewalls:
          providerFirewallIds && providerFirewallIds.length > 0
            ? providerFirewallIds
            : undefined, // Attach firewalls if provided
        diskSizeGb: cluster.diskSizeGb,
        networks: providerNetworkIds,
      },
    };

    if (providerFirewallIds && providerFirewallIds.length > 0) {
      this.logger.log(
        `Attaching ${providerFirewallIds.length} firewall(s) to worker node ${serverName}`,
      );
    }
    if (providerNetworkIds && providerNetworkIds.length > 0) {
      this.logger.log(
        `Attaching worker node ${serverName} to provider network(s) ${providerNetworkIds.join(', ')} at creation`,
      );
    }

    await this.infrastructureQueue.add('create-server', createServerJobData, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
    });

    // Wait for server creation
    await this.waitForOperation(
      createServerJobData.operationId,
      SERVER_PURCHASE_LIMIT_MS,
    );

    // Get server details
    const providerService = this.providerFactory.getProvider(
      cluster.provider as CloudProvider,
    );
    const servers = await providerService.listServersAsDto();
    const workerServer = servers.find((s) => s.name === serverName);

    if (!workerServer) {
      throw new Error(`Worker server ${serverName} not found after creation`);
    }

    // Update node
    node.providerResourceId = workerServer.id;
    node.ipAddress = workerServer.public_ip || workerServer.private_ip;
    node.privateIp = workerServer.private_ip ?? overlay.address ?? null;
    // The server exists; the node does not take work until it has joined.
    node.status = NodeStatus.JOINING;
    node.hourlyPriceEur = await this.nodePriceService.resolveHourlyEur(
      cluster.provider,
      node.serverType,
      workerServer.location ?? location,
    );
    if (cluster.metadata?.vnetConfig) {
      if (!workerServer.private_ip) {
        throw new Error(
          `Worker node ${serverName} has no private IP after VNet attachment — K3s join would fail (network=${cluster.metadata.vnetConfig.vnetId})`,
        );
      }
      node.subnetId = cluster.metadata.vnetConfig.subnetId ?? null;
      node.metadata = {
        ...node.metadata,
        vnetAttachment: {
          vnetId: cluster.metadata.vnetConfig.vnetId,
          subnetId: cluster.metadata.vnetConfig.subnetId,
          privateIp: workerServer.private_ip,
          attachedAt: new Date().toISOString(),
          source: 'create-time',
        },
      };
    }
    await this.nodeRepository.save(node);

    await this.billingIntervals.openNodeInterval({
      clusterId: cluster.id,
      nodeId: node.id,
      serverName: node.serverName,
      providerResourceId: node.providerResourceId,
      provider: cluster.provider,
      region: location,
      location: workerServer.location,
      serverType: shape,
      diskGb: cluster.diskSizeGb,
      nodeType: node.nodeType,
    });
    await this.clusterFirewall.admitNode(cluster.id, node.id);

    if (joinLater) {
      this.logger.log(
        `Server ${serverName} bought (privateIp=${node.privateIp ?? 'none'}); it waits to be told where to join`,
      );
      return node;
    }
    this.logger.log(
      `Worker node ${serverName} provisioned (privateIp=${node.privateIp ?? 'none'}). Waiting for K3s join...`,
    );

    return this.awaitJoin(cluster, node, k3sRole, operationId, {
      tailLog: captureInstallLog,
    });
  }

  /** A server that joins now takes the cluster's setting; an agent and a later join need none here. */
  private async joiningServerEncrypts(
    cluster: ClusterEntity,
    k3sRole: 'server' | 'agent',
    joinLater: boolean,
  ): Promise<boolean> {
    if (k3sRole !== 'server' || joinLater) return false;
    return this.clusterEncryptsSecrets(cluster);
  }

  /** Whether the cluster's servers encrypt secrets at rest, as K3s recorded on one of them. */
  async clusterEncryptsSecrets(cluster: ClusterEntity): Promise<boolean> {
    if (!cluster.kubeconfigEncrypted) return false;
    const kubeconfig = this.encryptionService.decrypt(
      cluster.kubeconfigEncrypted,
    );
    const nodes = await this.kubernetesService.listNodes(kubeconfig);
    const server = nodes.find(
      (n) =>
        n.metadata?.labels?.['node-role.kubernetes.io/control-plane'] ===
        'true',
    );
    return encryptsSecrets(
      server?.metadata?.annotations?.[NODE_ARGS_ANNOTATION],
    );
  }

  /** Where Flui reaches a node over SSH from where this API runs. */
  nodeSshHost(cluster: ClusterEntity, node: ClusterNodeEntity): string | null {
    return installLogTarget({
      publicIp: node.ipAddress,
      privateIp: node.privateIp,
      controlCluster: isControlClusterType(cluster.clusterType),
      apiInCluster: apiRunsInCluster(),
    });
  }

  private async awaitJoin(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
    k3sRole: 'server' | 'agent',
    operationId: string,
    {
      tailLog,
      onRestart,
    }: {
      tailLog?: boolean;
      onRestart?: () => Promise<void>;
    } = {},
  ): Promise<ClusterNodeEntity> {
    const serverName = node.serverName;
    await this.updateOperationProgress(
      operationId,
      60,
      `Server ${serverName} is up; waiting for it to join the cluster...`,
    );
    const logHost = this.nodeSshHost(cluster, node);
    const access = logHost ? this.nodeCredentials(logHost) : undefined;
    const tail =
      tailLog && access
        ? () => this.tailInstallLog(operationId, cluster.id, logHost, access)
        : undefined;
    const refuseIfFirstServerStopped =
      k3sRole === 'agent' && cluster.status === ClusterStatus.CREATING
        ? await this.firstServerWatch(cluster)
        : null;
    const resume = access
      ? async () => {
          await refuseIfFirstServerStopped?.();
          const install = await this.resumeStoppedInstall(
            cluster,
            node,
            logHost,
            access,
          );
          if (install?.outcome === 'restarted') {
            await onRestart?.();
            await this.updateOperationProgress(
              operationId,
              60,
              installingAgain(serverName, install),
            ).catch((err) =>
              this.logger.warn(
                `Could not record that ${serverName} is installed again: ${err.message}`,
              ),
            );
          }
          return install;
        }
      : undefined;

    let joinedLabels: Record<string, string> | undefined;
    try {
      joinedLabels = await this.waitForNodeReady(
        cluster,
        serverName,
        undefined,
        undefined,
        tail,
        resume,
      );
    } catch (err) {
      if (err instanceof CreationCancelled) throw err;
      const failure =
        err instanceof Error && !(err instanceof InstallStopped)
          ? await this.explainedByConsole(cluster, node, err)
          : err;
      node.status = NodeStatus.ERROR;
      node.metadata = {
        ...node.metadata,
        joinError: {
          message: failure instanceof Error ? failure.message : String(failure),
          timestamp: new Date().toISOString(),
          neverJoined: true,
        },
      };
      await this.nodeRepository.save(node);
      // K3s refuses a new machine under a name it already knows. While the
      // cluster is being created the same machine is tried again, and it is
      // the one K3s knows.
      if (cluster.status !== ClusterStatus.CREATING) {
        await this.cleanupK3sNodeArtifacts(cluster, serverName);
      }
      throw failure;
    }

    await tail?.();
    await this.refuseUnlessServer(
      node,
      k3sRole,
      await this.labelsOnceServer(cluster, serverName, k3sRole, joinedLabels),
    );
    node.status = NodeStatus.READY;
    const { joinError: _earlier, ...metadata } = node.metadata ?? {};
    node.metadata = metadata;
    await this.nodeRepository.save(node);
    this.logger.log(`Worker node ${serverName} joined cluster and is Ready`);
    return node;
  }

  /**
   * K3s labels a server as part of the control plane shortly after the node
   * turns Ready, so a server read at that instant can look like an agent.
   */
  private async labelsOnceServer(
    cluster: ClusterEntity,
    nodeName: string,
    k3sRole: 'server' | 'agent',
    labels: Record<string, string> | undefined,
  ): Promise<Record<string, string> | undefined> {
    let current = labels;
    const deadline = Date.now() + SERVER_LABEL_WAIT_MS;
    while (
      serverJoinRefusal(nodeName, k3sRole, current) &&
      Date.now() < deadline
    ) {
      await this.sleep(SERVER_LABEL_POLL_MS);
      current = await this.waitForNodeReady(cluster, nodeName);
    }
    return current;
  }

  private async refuseUnlessServer(
    node: ClusterNodeEntity,
    k3sRole: 'server' | 'agent',
    labels: Record<string, string> | undefined,
  ): Promise<void> {
    const refusal = serverJoinRefusal(node.serverName, k3sRole, labels);
    if (!refusal) return;
    const { haRole: _dropped, ...rest } = node.metadata ?? {};
    node.status = NodeStatus.ERROR;
    node.metadata = {
      ...rest,
      joinError: { message: refusal, timestamp: new Date().toISOString() },
    };
    await this.nodeRepository.save(node);
    throw new Error(refusal);
  }

  /**
   * Poll the cluster until the named node appears Ready in the Kubernetes API.
   * Throws an explicit error on timeout — caller should surface it as the
   * operation failure reason. An install `resume` started again gets the whole
   * timeout from then, within what a server may take to join in all.
   */
  private async waitForNodeReady(
    cluster: ClusterEntity,
    nodeName: string,
    timeoutMs = LATER_SERVER_LIMIT_MS,
    intervalMs = 5_000,
    onTick?: () => Promise<void>,
    resume?: () => Promise<InstallCheck | null>,
  ): Promise<Record<string, string>> {
    if (!cluster.kubeconfigEncrypted) {
      throw new Error(
        `Cluster ${cluster.name} has no kubeconfig — cannot verify node ${nodeName} join`,
      );
    }
    const kubeconfig = this.encryptionService.decrypt(
      cluster.kubeconfigEncrypted,
    );
    const { coreApi } = this.kubernetesService.getKubeClient(kubeconfig);

    const started = Date.now();
    let deadline = started + timeoutMs;
    let lastErr: string | undefined;
    let stoppedBecause = '';

    while (Date.now() < deadline) {
      try {
        const resp = await answerWithin<unknown>(
          coreApi.readNode({ name: nodeName }),
          NODE_ANSWER_LIMIT_MS,
        );
        const node = (resp as any).body ?? resp;
        const conditions = node?.status?.conditions ?? [];
        const ready = conditions.find((c: any) => c.type === 'Ready');
        if (ready?.status === 'True') {
          this.logger.log(
            `Node ${nodeName} joined cluster and is Ready (took ~${Math.round((Date.now() - started) / 1000)}s)`,
          );
          return labelsOf(node);
        }
        lastErr = ready
          ? `Ready=${ready.status} (${ready.reason ?? 'no reason'}: ${ready.message ?? ''})`
          : 'Ready condition missing';
      } catch (err: any) {
        const code = err?.code ?? err?.response?.statusCode;
        if (code === 404) {
          lastErr = 'node not yet registered with API server';
        } else {
          lastErr = err?.message ?? String(err);
        }
      }
      await onTick?.();
      const install = await resume?.();
      if (install?.outcome === 'restarted') {
        deadline = Math.min(Date.now() + timeoutMs, started + JOIN_LIMIT_MS);
      }
      if (install?.outcome === 'has-k3s') {
        stoppedBecause = ` Its install stopped: ${install.reason}.`;
      }
      await this.sleep(intervalMs);
    }
    await onTick?.();

    throw new NodeNotReady(
      nodeName,
      Date.now() - started,
      `Server provisioned but K3s agent join failed or unreachable. Last status: ${lastErr ?? 'unknown'}.${stoppedBecause} ` +
        `Investigate via SSH (cloud-init logs, /var/log/k3s-worker-init.log, journalctl -u k3s-agent).`,
    );
  }

  /**
   * Remove leftover K3s artifacts for a node hostname:
   *   - the Node object in the API server
   *   - the `<nodename>.node-password.k3s` Secret in kube-system
   *
   * K3s rejects subsequent joins for the same hostname when the stored
   * node-password hash doesn't match what the new agent presents — so a
   * partial-join failure leaves the hostname unusable until both are gone.
   * Best-effort: 404s are swallowed so the caller can run this idempotently
   * before retries or in the explicit removeWorker flow.
   */
  private async cleanupK3sNodeArtifacts(
    cluster: ClusterEntity,
    nodeName: string,
  ): Promise<void> {
    if (!cluster.kubeconfigEncrypted) return;
    let coreApi: any;
    try {
      const kubeconfig = this.encryptionService.decrypt(
        cluster.kubeconfigEncrypted,
      );
      coreApi = this.kubernetesService.getKubeClient(kubeconfig).coreApi;
    } catch (err) {
      this.logger.warn(
        `cleanupK3sNodeArtifacts: cannot read kubeconfig for cluster ${cluster.id}: ${(err as Error).message}`,
      );
      return;
    }
    try {
      await coreApi.deleteNode({ name: nodeName });
      this.logger.log(`Deleted K3s node ${nodeName}`);
    } catch (err: any) {
      const code = err?.code ?? err?.response?.statusCode;
      if (code !== 404) {
        this.logger.warn(
          `Failed to delete K3s node ${nodeName}: ${err?.message ?? err}`,
        );
      }
    }
    try {
      await coreApi.deleteNamespacedSecret({
        name: `${nodeName}.node-password.k3s`,
        namespace: 'kube-system',
      });
      this.logger.log(`Deleted node-password secret for ${nodeName}`);
    } catch (err: any) {
      const code = err?.code ?? err?.response?.statusCode;
      if (code !== 404) {
        this.logger.warn(
          `Failed to delete node-password secret for ${nodeName}: ${err?.message ?? err}`,
        );
      }
    }
  }

  /**
   * Resolve provider-side network IDs to attach when creating a server.
   * Uses the cluster's vnetConfig.vnetId (Flui UUID) to look up the provider VNet ID.
   */
  private async resolveProviderNetworkIds(
    cluster: ClusterEntity,
  ): Promise<string[] | undefined> {
    const vnetId = cluster.metadata?.vnetConfig?.vnetId;
    if (!vnetId) {
      return undefined;
    }
    try {
      const vnet = await this.vnetsService.getVNet(vnetId);
      return vnet.providerResourceId ? [vnet.providerResourceId] : undefined;
    } catch (err) {
      this.logger.error(
        `Failed to resolve provider network ID for VNet ${vnetId}: ${err.message}`,
      );
      throw err;
    }
  }

  /**
   * Attach a cluster node to VNet
   */
  private async attachNodeToVNet(
    node: ClusterNodeEntity,
    vnetConfig: any,
    cluster: ClusterEntity,
  ): Promise<void> {
    try {
      if (!node.providerResourceId) {
        throw new Error(
          'Node must have a provider resource ID before VNet attachment',
        );
      }

      // Determine which subnet to use
      let subnetId = vnetConfig.subnetId;

      // If no specific subnet provided, get the first available subnet from the VNet
      if (!subnetId) {
        const subnetsResponse = await this.subnetsService.listSubnets({
          vnetId: vnetConfig.vnetId,
        });
        if (!subnetsResponse.subnets || subnetsResponse.subnets.length === 0) {
          throw new Error(`No subnets found in VNet ${vnetConfig.vnetId}`);
        }
        subnetId = subnetsResponse.subnets[0].id;
        this.logger.log(
          `Auto-selected subnet ${subnetId} for node ${node.serverName}`,
        );
      }

      // Attach server to subnet
      const attachmentDto = {
        serverId: node.providerResourceId,
        ip: vnetConfig.autoAssignIp === false ? vnetConfig.ip : undefined,
      };

      await this.subnetsService.attachServerToSubnet(subnetId, attachmentDto);

      node.subnetId = subnetId;
      node.metadata = {
        ...node.metadata,
        vnetAttachment: {
          vnetId: vnetConfig.vnetId,
          subnetId: subnetId,
          attachedAt: new Date().toISOString(),
          autoAssignedIp: vnetConfig.autoAssignIp !== false,
        },
      };

      await this.nodeRepository.save(node);

      this.logger.log(
        `Successfully attached node ${node.serverName} (${node.providerResourceId}) to subnet ${subnetId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to attach node ${node.serverName} to VNet: ${error.message}`,
        error.stack,
      );
      // Don't throw - log the error but continue cluster creation
      // Store error in node metadata for troubleshooting
      node.metadata = {
        ...node.metadata,
        vnetAttachmentError: {
          message: error.message,
          timestamp: new Date().toISOString(),
        },
      };
      await this.nodeRepository.save(node);
    }
  }

  /**
   * Wait for an operation to complete
   */
  private async waitForOperation(
    operationId: string,
    maxWaitMs = 600000,
  ): Promise<void> {
    const startTime = Date.now();
    const checkInterval = 5000; // 5 seconds
    let checks = 0;

    this.logger.log(
      `Waiting for operation ${operationId} (timeout: ${maxWaitMs / 1000}s)`,
    );

    while (Date.now() - startTime < maxWaitMs) {
      await this.sleep(checkInterval);
      checks++;

      const operation = await this.operationRepository.findOne({
        where: { id: operationId },
      });

      if (!operation) {
        throw new Error(`Operation ${operationId} not found`);
      }

      this.logger.log(
        `Operation ${operationId} check #${checks}: status=${operation.status} ` +
          `progress=${operation.progress ?? 0}% elapsed=${Math.round((Date.now() - startTime) / 1000)}s` +
          (operation.metadata?.message
            ? ` msg="${operation.metadata.message}"`
            : ''),
      );

      if (operation.status === OperationStatus.COMPLETED) {
        this.logger.log(
          `Operation ${operationId} completed after ${checks} checks (${Math.round((Date.now() - startTime) / 1000)}s)`,
        );
        return;
      }

      if (operation.status === OperationStatus.FAILED) {
        // Guard against a stale FAILED status from a previous Bull retry attempt:
        // if this operation was JUST created (less than checkInterval ago) and
        // it is already FAILED without having been IN_PROGRESS, it is a leftover from
        // a prior job invocation — wait one more cycle before giving up.
        const ageMs = operation.updatedAt
          ? Date.now() - new Date(operation.updatedAt).getTime()
          : 0;
        if (checks === 1 && ageMs > maxWaitMs / 2) {
          this.logger.warn(
            `Operation ${operationId} found in FAILED state on first check ` +
              `(age: ${Math.round(ageMs / 1000)}s) — likely a stale status from a previous attempt, waiting one more cycle`,
          );
          continue;
        }

        const errorMsg =
          operation.errorMessage ||
          operation.metadata?.error ||
          'Unknown error';
        // The fields `BaseOperationMetadata` actually declares, by name, plus
        // the names of whatever else is in there. The blob used to be dumped
        // whole, and it is an index signature written from a hundred call
        // sites: what it holds is not knowable from here, which is the reason
        // not to print it. Naming the declared fields keeps the diagnostic the
        // dump was read for.
        const meta = (operation.metadata ?? {}) as Record<string, unknown>;
        const declared = ['stepDescription', 'failedAt', 'message', 'stack']
          .filter((k) => meta[k] !== undefined)
          .map((k) => `${k}=${String(meta[k])}`)
          .join(' ');
        const otherKeys = Object.keys(meta).filter(
          (k) =>
            ![
              'stepDescription',
              'failedAt',
              'message',
              'stack',
              'error',
            ].includes(k),
        );
        this.logger.error(
          `Operation ${operationId} FAILED after ${checks} checks: ${errorMsg} ` +
            `${declared}` +
            (otherKeys.length
              ? ` | other metadata keys: ${otherKeys.join(', ')}`
              : ''),
        );
        if (meta.refused) {
          throw new ServerRefused(errorMsg, meta.soldOut === true);
        }
        throw new Error(errorMsg);
      }
    }

    throw new Error(
      `Operation ${operationId} timed out after ${maxWaitMs / 1000}s (${checks} checks)`,
    );
  }

  /**
   * Update operation progress
   */
  /**
   * Report progress *within the step the caller is already in*, resolved from the
   * operation row rather than passed in — node creation is driven from several
   * flows (create-cluster master, create-cluster workers, add-worker) that each
   * sit at a different step index.
   *
   * `stepProgress` is 0-100 of the current step, not of the operation. Writing
   * only the flat `progress` field, as this used to, meant the UI never saw any
   * of it: the tracker derives its bar from the step weights and
   * currentStepProgress and ignores `progress` whenever the operation carries
   * steps. The bar sat at the step's floor for the entire wait — 147s of the 148s
   * a single-node create takes — and then jumped to done.
   */
  private async updateOperationProgress(
    operationId: string,
    stepProgress: number,
    message: string,
    state: Record<string, unknown> = {},
  ): Promise<void> {
    const operation = await this.operationRepository.findOne({
      where: { id: operationId },
    });
    if (!operation) return;

    const savedSteps = operation.metadata?.operationSteps ?? [];
    operation.currentStepProgress = stepProgress;
    operation.progress = savedSteps.length
      ? calculateOperationProgressFromSaved(
          savedSteps,
          operation.currentStepIndex ?? 0,
          stepProgress,
        )
      : stepProgress;
    operation.metadata = {
      ...operation.metadata,
      ...state,
      message,
      timestamp: new Date(),
    };
    await this.operationRepository.save(operation);

    this.logger.debug(
      `Operation ${operationId}: step ${operation.currentStepIndex} at ${stepProgress}% (overall ${operation.progress}%) - ${message}`,
    );
  }

  /**
   * Sleep utility
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Get control cluster if it exists and is ready
   * Returns null if no control cluster exists or if it's not ready
   */
  /**
   * Identifies the bootstrap key in the log without being it.
   *
   * There used to be a `DEBUG_LOG_BOOTSTRAP_KEYS` switch here that printed the
   * private half. A switch is not a safeguard: it only has to be turned on once,
   * by whoever is debugging a failed provision, for the key that opens every
   * node of the cluster to land in log aggregation for its retention period.
   * The fingerprint answers the question that switch was there for — is this
   * the same key the node was given — and answers nothing else.
   */
  private logBootstrapKeyFingerprint(
    label: string,
    serverName: string,
    bootstrapKey: { fingerprint: string },
  ): void {
    // The key's own fingerprint, the one `SSHKeyGeneratorService` computed and
    // the one written to `ssh_keys.fingerprint` — not a fresh digest of the
    // text. A value that looks like an SSH fingerprint but matches neither
    // `ssh-keygen -lf` on the node nor the row in the table answers the only
    // question this line exists for: is the node holding this key.
    this.logger.log(
      `Bootstrap SSH key (${label}) for ${serverName}: ${bootstrapKey.fingerprint}`,
    );
  }

  /**
   * The cluster's bootstrap keypair, minted once and reused for every node and
   * every retry.
   *
   * Regenerating is unrecoverable: the public half only reaches the node via
   * cloud-init, which is frozen at server-create time and runs once on first
   * boot. A retry reuses the existing server (creation is idempotent by name),
   * so a fresh key is never installed on it and every later SSH gets
   * "Permission denied (publickey)".
   */
  private async ensureBootstrapKey(
    cluster: ClusterEntity,
    nodeType: 'master' | 'worker',
  ): Promise<{ id: string; publicKey: string; privateKey: string }> {
    const existing = await this.accessService.getBootstrapKeyMaterialForCluster(
      cluster.id,
    );
    if (existing) {
      this.logger.log(
        `Reusing bootstrap key ${existing.id} for cluster ${cluster.name} (${nodeType})`,
      );
      return existing;
    }

    this.logger.log(`Generating bootstrap key for cluster ${cluster.name}`);
    const generated = await this.keyGenerator.generateKeyPair('ed25519');
    this.logBootstrapKeyFingerprint(
      nodeType.toUpperCase(),
      cluster.name,
      generated,
    );

    const saved = await this.accessService.createSSHKey({
      // Unique per key: a provider registry refuses a second key under a name it
      // already holds, and a cluster mints a new one whenever the old one is lost.
      name: `flui-bootstrap-cluster-${cluster.name}-${Date.now().toString(36)}`,
      public_key: generated.publicKey,
      private_key: generated.privateKey, // Will be encrypted in storage
      fingerprint: generated.fingerprint,
      type: 'ed25519',
      temporary: true, // Marked for cleanup once CA enrollment has happened
      metadata: {
        purpose: 'bootstrap',
        scope: 'cluster',
        clusterId: cluster.id,
        clusterName: cluster.name,
      },
      tags: {
        'cluster-id': cluster.id,
        'cluster-name': cluster.name,
        purpose: 'bootstrap',
        'node-type': 'master',
        'auto-generated': 'true',
      },
    });

    // Record before anything can fail: an unrecorded key is one a retry can't find.
    cluster.bootstrapKeyId = saved.id;
    await this.clusterRepository.update(cluster.id, {
      bootstrapKeyId: saved.id,
    });

    return {
      id: saved.id,
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
    };
  }

  private topologyOf(
    provider: string,
    location?: string | null,
  ): NodeTopology | null {
    const cloud = provider as CloudProvider;
    if (!this.capabilitiesFactory.isProviderSupported(cloud)) return null;
    return this.capabilitiesFactory
      .getCapabilitiesService(cloud)
      .nodeTopology(location);
  }

  /**
   * Idempotent by (clusterId, serverName): the queue re-runs node creation from
   * the top on retry, while server creation is idempotent by name. A blind insert
   * would pile up duplicate rows pointing at the same server — inflating the
   * cluster's recomputed nodeCount — and mint a fresh node.id that no longer
   * matches the SERVER_ID the already-booted node reports for its metrics.
   */
  private async ensureNodeRecord(
    cluster: ClusterEntity,
    serverName: string,
    nodeType: NodeType,
    metadata: Record<string, unknown> = {},
    serverType?: string | null,
    region?: string | null,
  ): Promise<ClusterNodeEntity> {
    const shape = serverType || cluster.nodeSize || null;
    const where = region || cluster.region || null;
    const clusterId = cluster.id;
    const existing = await this.nodeRepository.findOne({
      where: { clusterId, serverName },
    });
    if (existing) {
      this.logger.log(
        `Reusing node record ${existing.id} for ${nodeType} ${serverName}`,
      );
      return existing;
    }
    const node = await this.nodeRepository.save(
      this.nodeRepository.create({
        clusterId,
        serverName,
        providerResourceId: '', // Will be updated after server creation
        nodeType,
        status: NodeStatus.CREATING,
        provider: cluster.provider,
        region: where,
        serverType: shape,
        hourlyPriceEur: await this.nodePriceService.resolveHourlyEur(
          cluster.provider,
          shape,
          where,
        ),
        metadata,
      }),
    );
    this.logger.log(
      `Created node record with ID ${node.id} for ${nodeType} ${serverName}`,
    );
    return node;
  }

  /**
   * Only a control cluster keeps the CA's private key, to sign terminal
   * certificates. A workload master would carry it in its user-data, which any
   * pod on that node can read from the provider's metadata service.
   */
  private async loadCaKeyPair(withPrivateKey: boolean): Promise<{
    caPublicKey: string;
    caPrivateKey?: string;
  }> {
    if (!withPrivateKey) {
      return { caPublicKey: await this.caManager.nodeTrustKeys() };
    }
    const caPublicKey = await this.caManager.getCAPublicKey();
    this.logger.log(
      `CA public key preview: ${caPublicKey.substring(0, 60)}...`,
    );

    let caPrivateKey: string;
    try {
      caPrivateKey = await this.caManager.getCAPrivateKey();
    } catch (e) {
      throw new Error(
        `Cannot provision a new cluster: SSH CA private key is not available ` +
          `(env SSH_CA_PRIVATE_KEY empty, no file at ~/.flui/profiles/<profile>/ca/ca_key, ` +
          `and no encrypted private key in the certificate_authorities table). ` +
          `The freshly-created cluster would be unable to issue ephemeral SSH ` +
          `certs (Dashboard terminal, in-cluster ops). ` +
          `Underlying: ${(e as Error).message}`,
      );
    }
    this.logger.log(
      `CA private key resolved — will be injected into flui-secrets`,
    );
    return { caPublicKey, caPrivateKey };
  }

  /**
   * Records the private network a node turned out to be on.
   *
   * The attachment can happen at the infrastructure level without the
   * registration ever following, and on a same-provider pair that sends
   * management traffic down the public path while a private one sits unused.
   *
   * Adopting from the address is safe in a way that guessing is not: the
   * address is what the machine actually has, and the subnet either contains it
   * or does not.
   */
  private async adoptVNetFromAddress(
    cluster: ClusterEntity,
    privateIp: string,
  ): Promise<void> {
    try {
      const subnets = await this.vnetSubnetRepository.find({
        relations: ['vnet'],
      });
      const match = subnets.find(
        (s) => s.ipRange && cidrContains(s.ipRange, privateIp),
      );
      if (!match) return;
      cluster.metadata = {
        ...cluster.metadata,
        vnetConfig: {
          vnetId: match.vnetId,
          subnetId: match.id,
          autoAssignIp: true,
        },
      };
      await this.clusterRepository.update(cluster.id, {
        metadata: cluster.metadata,
      });
      this.logger.log(
        `[vnet] ${cluster.name} was attached to ${match.ipRange} without being ` +
          `recorded — registered subnet ${match.id}`,
      );
    } catch (err) {
      // Never fatal: a cluster that exists with an unrecorded network is the
      // state we are improving on, not one worth failing a creation over.
      this.logger.warn(
        `[vnet] could not adopt the network for ${cluster.name}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Everything this node needs to raise its own tunnel before K3s installs:
   * its address, which kind of network it is on, and who its siblings are.
   *
   * Swallows its own failure on purpose, but only in `overlay` mode — there a
   * missing tunnel costs a certificate regeneration later, which beats a
   * cluster that cannot be created. In `mesh` mode the tunnel *is* the
   * cluster's private network, so a failure is not something to continue past.
   */
  /** The ranges of the subnet(s) this cluster's nodes sit on, or none. */
  /**
   * The ruleset a node boots with when its firewall lives on the host. The
   * reconciler replaces it once the node answers SSH; until then it has to let
   * the cluster form: the private network, the master, and the control.
   */
  private async hostFirewallAtBoot(
    cluster: ClusterEntity,
    peers: Array<string | undefined>,
  ): Promise<HostFirewallBoot | undefined> {
    const backend = this.capabilitiesFactory
      .getCapabilitiesService(cluster.provider as CloudProvider)
      .getStaticCapabilities().firewall.backend;
    if (backend !== 'host-nftables') return undefined;

    const peerCidrs = peers
      .filter((ip): ip is string => !!ip && /^(\d{1,3}\.){3}\d{1,3}$/.test(ip))
      .map((ip) => `${ip}/32`);
    return {
      rules: getFirewallRulesForClusterType(
        isControlClusterType(cluster.clusterType) ? 'control' : 'workload',
        ['0.0.0.0/0', '::/0'],
      ),
      internalCidrs: [
        ...new Set([
          ...DEFAULT_INTERNAL_CIDRS,
          ...(await this.privateNetworksOf(cluster)),
          ...peerCidrs,
        ]),
      ],
    };
  }

  private async privateNetworksOf(cluster: ClusterEntity): Promise<string[]> {
    const vnetConfig = (
      cluster.metadata as {
        vnetConfig?: { vnetId?: string; subnetId?: string };
      } | null
    )?.vnetConfig;
    if (!vnetConfig?.subnetId && !vnetConfig?.vnetId) return [];
    try {
      const subnets = vnetConfig.subnetId
        ? await this.vnetSubnetRepository.find({
            where: { id: vnetConfig.subnetId },
          })
        : await this.vnetSubnetRepository.find({
            where: { vnetId: vnetConfig.vnetId },
          });
      return subnets
        .map((s) => s.ipRange?.trim())
        .filter((r): r is string => !!r);
    } catch (err) {
      this.logger.warn(
        `Could not read the private network of ${cluster.name} ` +
          `(${(err as Error).message}) — shared storage will not be exported`,
      );
      return [];
    }
  }

  /**
   * A control node is not a member: it is one of the ends members dial, set up
   * by the hub once it has joined. Only a workload node is reserved an address
   * and told who to dial — the primary as the control, every other control
   * node as a peer the bootstrap already knows how to append.
   */
  private async overlayPlanFor(
    cluster: ClusterEntity,
    nodeId: string,
  ): Promise<{
    address?: string;
    mode: 'overlay' | 'mesh';
    peers: BootstrapPeer[];
    control?: { publicKey: string; address: string; endpoint: string };
  }> {
    if (!managementNetworkOn() || isControlClusterType(cluster.clusterType)) {
      return { mode: 'overlay', peers: [] };
    }
    const handshake = await this.wgPeers
      .controlHandshakeDetails()
      .catch(() => undefined);
    const control = handshake
      ? {
          publicKey: handshake.publicKey,
          address: handshake.address,
          endpoint: handshake.others.length
            ? handshake.endpoint
            : dialedAt([handshake], controlSeenAt(cluster))[0].endpoint,
        }
      : undefined;
    const controlPeers = handshake?.others ?? [];
    const subnetId = await this.wgPeers.managedSubnetId(
      (cluster.metadata as { vnetConfig?: { subnetId?: string } } | null)
        ?.vnetConfig?.subnetId,
    );
    try {
      const peer = await this.wgPeers.reserveAddress({
        clusterId: cluster.id,
        nodeId,
        subnetId,
      });
      return {
        address: peer.managementIp,
        mode: subnetId ? 'mesh' : 'overlay',
        peers: [
          ...(subnetId ? await this.wgPeers.bootstrapPeersFor(nodeId) : []),
          ...controlPeers,
        ],
        control,
      };
    } catch (err) {
      if (subnetId) throw err;
      this.logger.warn(
        `[wg] could not reserve an overlay address for ${nodeId}: ` +
          `${(err as Error).message} — continuing without the SAN`,
      );
      return { mode: 'overlay', peers: [], control };
    }
  }

  private async resolveWorkerObservabilityIp(
    cluster: ClusterEntity,
  ): Promise<string | undefined> {
    if (isControlClusterType(cluster.clusterType)) {
      return cluster.masterPrivateIp ?? cluster.masterIpAddress ?? undefined;
    }
    return this.resolveControlClusterIp(cluster);
  }

  private async resolveControlClusterIp(
    cluster: ClusterEntity,
  ): Promise<string | undefined> {
    if (cluster.clusterType !== ClusterType.WORKLOAD) {
      this.logger.log(
        `📊 This is an control cluster - will NOT connect to remote control cluster`,
      );
      return undefined;
    }
    this.logger.log(
      `📊 This is a WORKLOAD cluster - checking for control cluster...`,
    );
    try {
      const obsCluster = await this.getControlCluster();
      if (obsCluster) {
        // One predicate for every management flow — see
        // ManagementAddressResolver. The discriminator is "do these two share a
        // routable private network", not "are they on the same provider": two
        // clusters on one provider but different VNets do not.
        const overlay = await this.wgPeers.overlayFor(cluster.id);
        const endpoint = this.managementAddress.controlEndpointFor(
          cluster,
          obsCluster,
          overlay && { ...overlay, onlyPath: !publicObservabilityIngestOpen() },
        );
        if (endpoint) {
          this.logger.log(
            `✅ Using control cluster at ${endpoint.address} for monitoring ` +
              `(${endpoint.path}: ${endpoint.reason})`,
          );
          this.logger.debug(
            `   Will pass OBSERVABILITY_CLUSTER_IP=${endpoint.address} to bootstrap script`,
          );
          return endpoint.address;
        }
        this.logger.warn(
          `⚠️ Control cluster ${obsCluster.name} has no address reachable from ` +
            `${cluster.name} — telemetry will not be shipped`,
        );
      }
      if (obsCluster) {
        this.logger.warn(
          `⚠️ Control cluster exists but is not ready (status: ${obsCluster.status})`,
        );
      } else {
        this.logger.warn(
          '⚠️ No control cluster found - cluster will have limited monitoring capabilities',
        );
      }
      this.logger.warn(
        `   OBSERVABILITY_CLUSTER_IP will be empty - cluster will use localhost for monitoring`,
      );
    } catch (error) {
      this.logger.error(
        `❌ Error retrieving control cluster: ${error.message}. Proceeding without remote monitoring.`,
        error.stack,
      );
      this.logger.warn(
        `   OBSERVABILITY_CLUSTER_IP will be empty - cluster will use localhost for monitoring`,
      );
    }
    return undefined;
  }

  /** Where Flui will reach the new node from. Never blocks a boot script. */
  private async fluiAccessSourcesNow(): Promise<string[]> {
    try {
      return await readFluiAccessSources(this.clusterRepository, this.wgPeers);
    } catch (err) {
      this.logger.warn(
        `[access] the control's addresses could not be read: ${(err as Error).message}`,
      );
      return [];
    }
  }

  private async getControlCluster(): Promise<ClusterEntity | null> {
    try {
      this.logger.debug('🔍 Searching for control cluster in database...');

      const obsCluster = await this.clusterRepository.findOne({
        where: liveControlWhere(),
        order: {
          createdAt: 'DESC', // Get most recent if multiple exist
        },
      });

      if (!obsCluster) {
        this.logger.warn(
          '❌ No control cluster found in database (clusterType = OBSERVABILITY)',
        );
        return null;
      }

      this.logger.debug(
        `✅ Found control cluster: ${obsCluster.name} (id: ${obsCluster.id})`,
      );
      this.logger.debug(
        `   - Status: ${obsCluster.status} (required: ${ClusterStatus.READY})`,
      );
      this.logger.debug(
        `   - Master IP: ${obsCluster.masterIpAddress || 'NOT SET'}`,
      );
      this.logger.debug(`   - Created: ${obsCluster.createdAt}`);

      // Only return if cluster is READY and has master IP
      if (
        obsCluster.status === ClusterStatus.READY &&
        obsCluster.masterIpAddress
      ) {
        this.logger.log(
          `✅ Control cluster is READY with master IP: ${obsCluster.masterIpAddress}`,
        );
        return obsCluster;
      }

      if (obsCluster.status !== ClusterStatus.READY) {
        this.logger.warn(
          `⚠️ Control cluster exists but status is ${obsCluster.status} (not READY)`,
        );
      }

      if (!obsCluster.masterIpAddress) {
        this.logger.warn(
          `⚠️ Control cluster exists but masterIpAddress is not set`,
        );
      }

      return null;
    } catch (error) {
      this.logger.error(
        `Error retrieving control cluster: ${error.message}`,
        error.stack,
      );
      return null;
    }
  }

  /**
   * Decide which master IP the kubeconfig's API-server URL should point at.
   *
   * Default (and every control cluster): the private VNet IP — 6443 is never
   * exposed publicly for same-network clusters. A WORKLOAD cluster that does not
   * share a private network with the control (the typical cross-provider case:
   * BYOS control, or a workload on a different provider/VNet) cannot reach that
   * private IP, so we bake the master's PUBLIC IP instead. This is decided per
   * cluster, never a global default, and only ever flips a workload to public.
   */
  private async resolveKubeconfigServerIp(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
  ): Promise<string> {
    const privateFirst = node.privateIp ?? node.ipAddress;
    if (cluster.clusterType !== ClusterType.WORKLOAD) return privateFirst;

    let control: ClusterEntity | null = null;
    try {
      control = await this.getControlCluster();
    } catch (err) {
      this.logger.warn(
        `[kubeconfig] control lookup failed (${(err as Error).message}); ` +
          `defaulting to private IP ${privateFirst}`,
      );
      return privateFirst;
    }

    // The same overlay context the firewall rule will use. Passing it in both
    // places is what makes "never a public endpoint without the rule that opens
    // it" true by construction rather than by discipline.
    const overlay = await this.wgPeers.nodeOverlayFor(node.id);
    const endpoint = this.managementAddress.apiServerEndpointFor(
      cluster,
      node,
      control,
      overlay,
    );
    if (!endpoint) return privateFirst;
    this.logger.log(
      `[kubeconfig] workload ${cluster.name} API server at ${endpoint.address} ` +
        `(${endpoint.path}: ${endpoint.reason})`,
    );
    return endpoint.address;
  }

  /** Bounded by wall clock, not attempt count: an attempt costs SSH time plus
   *  the delay, so a count-based budget shrinks as failures get faster. */
  private static readonly KUBECONFIG_FETCH_DEADLINE_MS = FIRST_SERVER_LIMIT_MS;
  private static readonly KUBECONFIG_FETCH_INTERVAL_MS = 5_000;
  /** Measured on Hetzner hel1: cloud-init reaches k3s.yaml ~106s after the
   *  server answers. Only paces the progress bar — never gates the fetch. */
  private static readonly KUBECONFIG_TYPICAL_WAIT_MS = 110_000;
  /** How long "permission denied" still reads as "too early" rather than "this
   *  node does not trust Flui's CA". The trust is the first thing the node's
   *  boot script writes, but sshd answers before cloud-init reaches it and
   *  refuses every certificate until then. */
  private static readonly KUBECONFIG_TRUST_GRACE_MS = 180_000;

  /**
   * When a node stops installing for a reason it knows, it says so on its
   * console and never reaches the step that installs the key — so what Flui
   * sees next is an SSH refusal that names the wrong cause. Read the console
   * where the provider serves it, and lead with the node's own sentence.
   */
  private async explainedByConsole(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
    err: Error,
  ): Promise<Error> {
    const reason = await this.stopReasonOnConsole(cluster, node);
    return reason
      ? stoppedFor(node.serverName, `${reason} (then: ${err.message})`)
      : err;
  }

  private async stopReasonOnConsole(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
  ): Promise<string | null> {
    const name = cluster.provider as CloudProvider;
    if (
      !node.providerResourceId ||
      !this.providerFactory.getSupportedProviders().includes(name)
    ) {
      return null;
    }
    const provider = this.providerFactory.getProvider(name) as {
      getConsoleOutput?: (serverId: string, length?: number) => Promise<string>;
    };
    if (typeof provider.getConsoleOutput !== 'function') return null;
    try {
      return fatalFromConsole(
        await provider.getConsoleOutput(node.providerResourceId, 80),
      );
    } catch {
      return null;
    }
  }

  /**
   * Fetch kubeconfig from master node via SSH.
   * Polls until k3s has written /etc/rancher/k3s/k3s.yaml, then replaces
   * 127.0.0.1 with the public IP.
   */
  private async fetchKubeconfigFromMaster(
    masterIp: string,
    access: NodeCredentials,
    serverIp: string,
    onWaiting?: (elapsedMs: number) => Promise<void>,
    onTailAttempt?: () => Promise<void>,
  ): Promise<string> {
    const started = Date.now();
    const deadline =
      started + ClusterOrchestrationService.KUBECONFIG_FETCH_DEADLINE_MS;
    let attempt = 0;
    let lastError = 'never attempted';

    while (Date.now() < deadline) {
      attempt++;
      const remainingMs = deadline - Date.now();
      // Rides the same SSH connectivity this loop already depends on — no
      // separate polling loop, no extra load beyond one more short exec per tick.
      await onTailAttempt?.();
      try {
        this.logger.log(
          `Fetching kubeconfig via SSH (attempt ${attempt}, ${Math.round(remainingMs / 1000)}s left)...`,
        );
        const raw = await this.execOnNode(
          masterIp,
          access,
          'cat /etc/rancher/k3s/k3s.yaml',
          20000,
        );

        if (!raw?.includes('apiVersion')) {
          throw new Error('Invalid kubeconfig received');
        }

        // serverIp is the private VNet IP by default; resolveKubeconfigServerIp
        // supplies the public IP for cross-network workloads (see its doc).
        const kubeconfig = kubeconfigAt(raw, serverIp);
        this.logger.log('✅ Kubeconfig fetched successfully from master');
        return kubeconfig;
      } catch (err) {
        lastError = err.message;

        // A certificate that stays refused is never accepted by waiting, and
        // burning the deadline hides the cause behind what reads as a slow
        // boot. But for the first minutes it is not yet a verdict: see
        // KUBECONFIG_TRUST_GRACE_MS.
        const elapsedMs = Date.now() - started;
        if (/permission denied|denied \(publickey\)/i.test(lastError)) {
          if (
            elapsedMs >= ClusterOrchestrationService.KUBECONFIG_TRUST_GRACE_MS
          ) {
            throw new Error(
              `Master kept refusing Flui's certificate for ` +
                `${Math.round(elapsedMs / 1000)}s — it does not trust Flui's SSH CA, ` +
                `so no amount of waiting will help: ${lastError}`,
            );
          }
          this.logger.log(
            `Master not accepting Flui's certificate yet ` +
              `(${Math.round(elapsedMs / 1000)}s in) — its boot script may not ` +
              `have trusted the CA yet`,
          );
        }

        this.logger.warn(
          `Kubeconfig fetch attempt ${attempt} failed: ${lastError}`,
        );
        await onWaiting?.(Date.now() - started);
        await this.sleep(
          Math.min(
            ClusterOrchestrationService.KUBECONFIG_FETCH_INTERVAL_MS,
            Math.max(0, deadline - Date.now()),
          ),
        );
      }
    }

    throw new Error(
      `Failed to fetch kubeconfig within ${Math.round(
        ClusterOrchestrationService.KUBECONFIG_FETCH_DEADLINE_MS / 60000,
      )} minutes (${attempt} attempts): ${lastError}`,
    );
  }

  private readonly tailWarned = new Set<string>();

  /**
   * Pulls whatever's new in a new node's cloud-init output since the last
   * tick and forwards it through InstallLogService (persists + relays over
   * the `/infrastructure` gateway), reaching the node with a certificate: the
   * boot script trusts Flui's CA before anything else, so only its first
   * seconds go unread, and the byte offset catches them up. Best-effort: a failure
   * here is the same "not up yet" the wait it rides alongside just hit, so it
   * is swallowed and retried next tick rather than aborting the creation.
   *
   * Bounded by the wait it rides: for a master, until it writes its
   * kubeconfig; for a worker, until it has joined the cluster. What either
   * does afterwards is not captured.
   */
  private installLogOf(cluster: ClusterEntity): string {
    return cluster.provider === CloudProvider.BYOS
      ? BYOS_INSTALL_LOG
      : CLOUD_INIT_LOG;
  }

  /** Reads on in the first server's install log, which goes on after the kubeconfig until Flui has finished installing. */
  async tailMasterInstallLog(
    cluster: ClusterEntity,
    operationId: string,
  ): Promise<void> {
    const master = cluster.masterNodeId
      ? await this.nodeRepository.findOne({
          where: { id: cluster.masterNodeId },
        })
      : null;
    const host = master ? this.nodeSshHost(cluster, master) : null;
    if (!host) return;
    await this.tailInstallLog(
      operationId,
      cluster.id,
      host,
      this.nodeCredentials(host),
      this.installLogOf(cluster),
    );
  }

  private async tailInstallLog(
    operationId: string,
    resourceId: string,
    nodeIp: string,
    access: NodeCredentials,
    source: string = CLOUD_INIT_LOG,
  ): Promise<void> {
    try {
      const { byteOffset, truncated } =
        await this.installLogService.getOffset(operationId);
      if (truncated) return;

      const chunk = await this.execOnNode(
        nodeIp,
        access,
        `tail -c +${byteOffset + 1} ${source} 2>/dev/null || true`,
        10000,
      );
      if (chunk) {
        await this.installLogService.appendChunk(
          operationId,
          resourceId,
          chunk,
          source,
        );
      }
    } catch (err) {
      // Said once per operation where it can be seen: a tail that never works
      // reads, from outside, exactly like a node with nothing to say.
      if (!this.tailWarned.has(operationId)) {
        this.tailWarned.add(operationId);
        this.logger.warn(
          `Install log of ${nodeIp} unreadable for operation ${operationId} (retried every tick): ${err.message}`,
        );
      } else {
        this.logger.debug(
          `Install log tail attempt failed again: ${err.message}`,
        );
      }
    }
  }
}

/** The reason a bootstrap gave up with, as it wrote it on the console. */
function stoppedFor(serverName: string, reason: string): InstallStopped {
  return new InstallStopped(serverName, {
    outcome: 'given-up',
    reason,
    run: 1,
  });
}

export function fatalFromConsole(console: string): string | null {
  const lines = console
    .split('\n')
    .map((l) => l.replace(/^\[[\s\d.]+\]\s*/, '').trim())
    .filter((l) => /\[Bootstrap\]\s*FATAL:/i.test(l));
  const last = lines.at(-1);
  return last
    ? last.replace(/^.*?\[Bootstrap\]\s*FATAL:\s*/i, '').trim()
    : null;
}
