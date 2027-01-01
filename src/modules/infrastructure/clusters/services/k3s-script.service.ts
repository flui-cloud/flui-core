import {
  DEFAULT_NAME_SERVERS,
  NameServersChoice,
  nameServersEnv,
} from '../utils/name-servers.core';
import { serverIsolationEnv } from '../../../node-maintenance/server-isolation.core';
import { Injectable, Logger } from '@nestjs/common';

import {
  BOOTSTRAP_CONFIG,
  INSTALL_FETCH_OPTIONS,
  installedReleaseOf,
} from 'src/config/bootstrap.config';
import { RELEASE } from 'src/config/release.config';
import { K3S_DEFAULT_VERSION, POD_NETWORK } from '../constants';
import {
  AGENT_TOKEN_CLEAR,
  AGENT_TOKEN_SETUP,
} from '../utils/join-tokens.util';
import { fluiDnsWebhookEnv } from '../utils/flui-dns-webhook-env.util';
import { k3sArtifactEnv } from 'src/config/k3s-artifacts.config';
import { FirewallRule } from 'src/modules/providers/interfaces/firewall-provider.interface';
import { renderHostFirewallPreamble } from 'src/modules/providers/core/firewall/host-firewall-preamble';
import { fluiAccessBootBlock } from '../../networking/flui-access';
import { overlayRulesetOptions } from 'src/modules/providers/core/firewall/overlay-ruleset-policy';
import {
  BootstrapPeer,
  encodeBootstrapPeers,
} from '../../networking/wireguard-config';
import {
  NodeTopology,
  TOPOLOGY_REGION_LABEL,
  TOPOLOGY_ZONE_LABEL,
  topologyLabels,
} from 'src/modules/providers/core/node-topology';

export interface HostFirewallBoot {
  rules: FirewallRule[];
  internalCidrs: string[];
}

export interface K3sMasterConfig {
  /**
   * Set on providers whose firewall lives on the host: the ruleset goes into
   * the boot script so the node is closed before k3s binds a port.
   */
  hostFirewall?: HostFirewallBoot;
  /** The control's addresses, kept out of the node's SSH bans from the first boot. */
  fluiAccessSources?: string[];
  serverId?: string; // Database node ID (ClusterNodeEntity.id) - used for observability metrics
  clusterId: string;
  clusterName: string;
  k3sToken: string;
  /** What workers join this cluster with, when it is not the servers' token. */
  k3sAgentToken?: string;
  /** The cluster's own choice; a server added later follows it. */
  serverIsolation?: boolean;
  /** Who the cluster asks for names; a server added later asks the same. */
  nameServers?: NameServersChoice;
  k3sVersion?: string;
  instanceId: string;
  instanceName: string;
  provider: string;
  caPublicKey?: string;
  caPrivateKey?: string;
  // Observability stack configuration
  deployObservabilityStack?: boolean;
  // Auth mode configuration
  authMode?: string;
  jwtSecret?: string;
  // Observability stack passwords (optional for backward compatibility)
  postgresPassword?: string;
  redisPassword?: string;
  // Multi-cluster observability
  controlClusterIp?: string;
  deployMonitoringAgent?: boolean;
  // Master node IP address for Prometheus configuration
  masterIp?: string;
  // Private IP on the environment VNet (used for K3s --node-ip / --advertise-address
  // and as the in-VNet endpoint other clusters reach the API on).
  privateIp?: string;
  /**
   * The node's address on the Flui management overlay, reserved before the
   * machine exists. Goes into the API server certificate as a third `--tls-san`
   * at first boot: adding it later means deleting the serving certificate and
   * restarting K3s on a live master, and there is no reason to pay that when
   * the address is knowable in advance.
   */
  wgAddress?: string;
  /**
   * What the node needs to raise its own side of the tunnel unaided: the
   * control's key, its address on the overlay, and where to dial it. All three
   * are known before the machine exists, which is what makes the node
   * self-installing rather than something Flui has to connect to and configure.
   */
  wgControl?: {
    publicKey: string;
    address: string;
    endpoint: string;
  };
  /**
   * `mesh` when this node's private network is one Flui builds rather than one
   * the provider offers. It changes two things on the node: the interface
   * listens as well as dials, and a failure to raise it becomes fatal — K3s is
   * about to bind its node IP there, so there is no public path to fall back
   * to.
   */
  wgMode?: 'overlay' | 'mesh';
  /** Siblings already known when this node is provisioned, so it can reach its
   *  own cluster at first boot instead of waiting for a reconcile. */
  wgPeers?: BootstrapPeer[];
  envVnet?: {
    vnetProviderResourceId: string;
    vnetProvider: string;
    vnetName: string;
    vnetIpRange: string;
    subnetProviderResourceId: string;
    subnetIpRange: string;
    subnetType: string;
    networkZone: string;
  };
  // Per-cluster nip.io hostname token. When set, system FQDNs become
  // auth/api/app.${token}.${masterIp}.nip.io — gives each cluster a unique
  // Let's Encrypt domain set so repeated test creations don't burn the
  // 5-certs-per-7-days rate limit on the same IP.
  nipHostnameToken?: string | null;
  /**
   * Flui shared storage configuration (NFS + fscache architecture).
   * When `enabled`, the master mounts a Flui-managed block storage Volume,
   * exports it via NFSv4, and reconfigures local-path-provisioner so all
   * catalog apps with `flui-shared` storage class write to it.
   *
   * `volumeDevicePath` is the Linux device path of the attached Volume
   * (e.g. /dev/disk/by-id/scsi-0HC_Volume_12345 for Hetzner). The
   * provider's createServer adapter computes this from the Volume id.
   *
   * Workers will mount NFS from `master.privateIp:/var/lib/flui/storage`.
   */
  sharedStorage?: {
    enabled: boolean;
    volumeDevicePath?: string;
    volumeSizeGb?: number;
    /** The cluster's private subnet(s): the only networks the NFS export is
     *  offered to, with the internal pod range. Empty means no export. */
    privateNetworks?: string[];
  };

  /**
   * The node's own storage for `flui-local` — the class every dedicated
   * workload, and therefore every database, writes to.
   *
   * Left unset it stays a folder on the root disk, which is how it has always
   * been and what existing clusters keep. Set, it becomes a filesystem of its
   * own with project quotas, which is the only way a tenancy's ceiling can be
   * made real and the only thing that stops one workload filling `/` and
   * taking k3s down with it.
   *
   * `device` is a Volume of its own; `sizeGb` asks for a file on the root disk
   * instead, which costs nothing and still bounds the damage.
   */
  localStorage?: {
    device?: string;
    sizeGb?: number;
  };

  /** Labelled on the node when it registers, so placement can tell sites apart. */
  topology?: NodeTopology | null;
}

/** Where a worker joins; one bought to join later is told by Flui instead, so its boot script carries no token. */
function joinEnv(config: K3sWorkerConfig): Record<string, string> {
  if (config.joinLater) {
    return {
      K3S_TOKEN: '',
      K3S_URL: '',
      MASTER_IP: '',
      FLUI_K3S_JOIN: 'later',
    };
  }
  return {
    K3S_TOKEN: config.k3sToken,
    K3S_URL: `https://${config.masterIp}:6443`,
    MASTER_IP: config.masterIp,
    FLUI_K3S_JOIN: 'now',
  };
}

export interface K3sWorkerConfig {
  /**
   * Set on providers whose firewall lives on the host: the ruleset goes into
   * the boot script so the node is closed before k3s binds a port.
   */
  hostFirewall?: HostFirewallBoot;
  /** The control's addresses, kept out of the node's SSH bans from the first boot. */
  fluiAccessSources?: string[];
  serverId?: string; // Database node ID (ClusterNodeEntity.id) - used for observability metrics
  clusterId: string;
  clusterName: string;
  k3sToken: string;
  /** What workers join this cluster with, when it is not the servers' token. */
  k3sAgentToken?: string;
  /** The cluster's own choice; a server added later follows it. */
  serverIsolation?: boolean;
  /** Who the cluster asks for names; a server added later asks the same. */
  nameServers?: NameServersChoice;
  masterIp: string;
  /** `server` joins the control plane and its datastore; absent is an agent, as always. */
  k3sRole?: 'agent' | 'server';
  /** A joining server must match the cluster's secret encryption at rest. */
  secretsEncryption?: boolean;
  /**
   * Bought before the first server exists: the node prepares itself and waits
   * for Flui to write where to join, so the boot script carries no token.
   */
  joinLater?: boolean;
  k3sVersion?: string;
  instanceId: string;
  instanceName: string;
  provider: string;
  caPublicKey?: string;
  // Multi-cluster observability
  controlClusterIp?: string;
  // Private IP on the environment VNet for K3s --node-ip on the worker.
  privateIp?: string;
  /** See `K3sMasterConfig` — the node's reserved overlay address, and what it
   *  needs to raise the tunnel unaided. */
  wgAddress?: string;
  wgControl?: {
    publicKey: string;
    address: string;
    endpoint: string;
  };
  wgMode?: 'overlay' | 'mesh';
  wgPeers?: BootstrapPeer[];
  /**
   * Flui shared storage configuration. When `enabled`, the worker installs
   * cachefilesd and mounts the master's NFS export. Workers do not have a
   * dedicated Flui Volume — only the master does. See §14 of the scaling doc.
   */
  sharedStorage?: {
    enabled: boolean;
    masterPrivateIp?: string;
  };

  /**
   * The node's own storage for `flui-local` — the class every dedicated
   * workload, and therefore every database, writes to.
   *
   * Left unset it stays a folder on the root disk, which is how it has always
   * been and what existing clusters keep. Set, it becomes a filesystem of its
   * own with project quotas, which is the only way a tenancy's ceiling can be
   * made real and the only thing that stops one workload filling `/` and
   * taking k3s down with it.
   *
   * `device` is a Volume of its own; `sizeGb` asks for a file on the root disk
   * instead, which costs nothing and still bounds the damage.
   */
  localStorage?: {
    device?: string;
    sizeGb?: number;
  };

  /** Labelled on the node when it registers, so placement can tell sites apart. */
  topology?: NodeTopology | null;
}

/**
 * How much of the node's disk `flui-local` may hold, when nothing says otherwise.
 *
 * A default rather than an option every caller has to remember: there are nine
 * places that build a bootstrap script, and a ceiling that depends on all nine
 * getting it right is not a ceiling. Left to a caller, the one that forgets
 * produces a node where a single workload can still fill `/` and take k3s down
 * with it — which is the failure this exists to prevent.
 *
 * The backing file is sparse, so this reserves nothing: it is a limit, not an
 * allocation, and an empty cluster is no smaller for having it. `sizeGb: 0`
 * opts out and keeps the older shape, a plain directory with no quota.
 */
const DEFAULT_LOCAL_STORAGE_GB = 20;

const CIDR_RE = /^[0-9a-fA-F:.]+\/\d{1,3}$/;
const ANYWHERE = new Set(['0.0.0.0/0', '::/0']);

/** Empty when the provider declares no topology, so the node joins unlabelled as before. */
export function topologyEnv(topology?: NodeTopology | null): {
  FLUI_NODE_ZONE: string;
  FLUI_NODE_REGION: string;
} {
  const labels = topologyLabels(topology);
  return {
    FLUI_NODE_ZONE: labels[TOPOLOGY_ZONE_LABEL] ?? '',
    FLUI_NODE_REGION: labels[TOPOLOGY_REGION_LABEL] ?? '',
  };
}

/** What the installer records as the release a master was built from. */
export function installedReleaseEnv(
  scriptsBaseUrl: string,
  release: { version: string | null; bootstrapRef: string } = RELEASE,
): { FLUI_BOOTSTRAP_REF: string; FLUI_RELEASE_VERSION: string } {
  const installed = installedReleaseOf(scriptsBaseUrl, release);
  return {
    FLUI_BOOTSTRAP_REF: installed.bootstrapRef ?? '',
    FLUI_RELEASE_VERSION: installed.platformRelease ?? '',
  };
}

/**
 * The export runs with no_root_squash, so a client list that falls back to
 * "anyone" hands root on the shared volume to the internet. Without a private
 * network there is nothing to share it with, and the list stays empty. Nodes
 * mount it from their own addresses; the pod range is never a client.
 */
export function nfsAllowedNetworks(privateNetworks?: string[]): string {
  const networks = (privateNetworks ?? [])
    .map((n) => n?.trim())
    .filter(
      (n): n is string =>
        !!n && CIDR_RE.test(n) && !ANYWHERE.has(n) && n !== POD_NETWORK,
    );
  if (!networks.length) return '';
  return [...new Set(networks)].join(',');
}

/** Nothing at all when the cluster has no such token: its scripts stay as they were. */
export function agentTokenEnv(token?: string): Record<string, string> {
  return token ? { K3S_AGENT_TOKEN: token } : {};
}

/** Only a control cluster keeps the SSH CA's private key; see `loadCaKeyPair`. */
function controlCaPrivateKey(config: K3sMasterConfig): string {
  return config.deployObservabilityStack ? config.caPrivateKey || '' : '';
}

@Injectable()
export class K3sScriptService {
  /** The node-local storage a script should build, with the default applied. */
  private resolveLocalStorage(localStorage?: {
    device?: string;
    sizeGb?: number;
  }): { device: string; sizeGb: number } {
    const device = localStorage?.device ?? '';
    // A device of its own needs no backing file, and asking for both would have
    // the script quietly prefer one.
    if (device) return { device, sizeGb: 0 };
    return {
      device: '',
      sizeGb: localStorage?.sizeGb ?? DEFAULT_LOCAL_STORAGE_GB,
    };
  }

  private readonly logger = new Logger(K3sScriptService.name);

  /**
   * Generate cloud-init script for K3s master node
   * Uses bootstrap approach: generates minimal script that downloads from GitHub
   */
  async generateMasterScript(config: K3sMasterConfig): Promise<string> {
    try {
      this.logger.log(
        `Generating bootstrap master script for cluster ${config.clusterName}`,
      );
      this.logger.debug(`Scripts URL: ${BOOTSTRAP_CONFIG.scriptsBaseUrl}`);

      if (config.deployObservabilityStack) {
        const missing: string[] = [];
        if (!config.jwtSecret) missing.push('jwtSecret');
        if (!config.postgresPassword) missing.push('postgresPassword');
        if (!config.redisPassword) missing.push('redisPassword');
        if (missing.length > 0) {
          throw new Error(
            `Cannot bootstrap control cluster ${config.clusterName}: missing required secrets [${missing.join(', ')}]. The caller must generate or provide them before invoking generateMasterScript.`,
          );
        }
      }

      // Log CA public key status
      if (config.caPublicKey) {
        const caPreview = config.caPublicKey.substring(0, 50) + '...';
        this.logger.log(
          `✅ CA public key will be included in cloud-init: ${caPreview}`,
        );
        this.logger.debug(
          `Full CA public key length: ${config.caPublicKey.length} chars`,
        );
      } else {
        this.logger.warn(
          '⚠️  CA public key is EMPTY - CA will NOT be installed on server!',
        );
      }

      // Log observability configuration
      this.logger.log(`📊 Observability Configuration:`);
      this.logger.log(
        `   - DEPLOY_OBSERVABILITY_STACK: ${config.deployObservabilityStack ? 'true' : 'false'}`,
      );
      this.logger.log(
        `   - OBSERVABILITY_CLUSTER_IP: ${config.controlClusterIp || '(empty - will use localhost)'}`,
      );
      this.logger.log(
        `   - DEPLOY_MONITORING_AGENT: ${config.deployMonitoringAgent ? 'true' : 'false'}`,
      );

      // Prometheus HTTP SD calls this endpoint to discover scrape targets.
      // Control cluster: Prometheus is in-cluster, use the K8s service URL directly.
      // Dev: fall back to WEBHOOK_BASE_URL (ngrok/tunnel).
      const rawFluiApiEndpoint = process.env.FLUI_API_ENDPOINT || '';
      const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)/i.test(
        rawFluiApiEndpoint,
      );
      let fluiApiEndpoint: string;
      if (config.deployObservabilityStack) {
        fluiApiEndpoint = 'http://flui-api.flui-system.svc.cluster.local:3000';
      } else if (isLocalhost) {
        fluiApiEndpoint = process.env.WEBHOOK_BASE_URL || '';
      } else {
        fluiApiEndpoint =
          rawFluiApiEndpoint || process.env.WEBHOOK_BASE_URL || '';
      }
      if (config.deployObservabilityStack) {
        if (fluiApiEndpoint) {
          this.logger.log(`   - FLUI_API_ENDPOINT: ${fluiApiEndpoint}`);
        } else {
          this.logger.warn(
            `   ⚠️  control cluster but FLUI_API_ENDPOINT/WEBHOOK_BASE_URL is empty — Prometheus HTTP SD will fail to reach the API. Set one of these in the API environment.`,
          );
        }
        this.logger.log(
          `   ℹ️  This is an control cluster - will deploy Loki/Prometheus locally`,
        );
      } else if (config.controlClusterIp) {
        this.logger.log(
          `   ℹ️  This is a WORKLOAD cluster - will send logs to ${config.controlClusterIp}:30100`,
        );
      } else {
        this.logger.warn(
          `   ⚠️  This is a WORKLOAD cluster but NO control cluster IP provided - will use localhost (monitoring may not work)`,
        );
      }

      // Generate bootstrap script that downloads and executes k3s-master-init.sh from GitHub
      const script = this.generateBootstrapScript(
        'master',
        {
          SCRIPTS_BASE_URL: BOOTSTRAP_CONFIG.scriptsBaseUrl,
          MANIFESTS_BASE_URL: BOOTSTRAP_CONFIG.scriptsBaseUrl.replace(
            '/scripts',
            '/manifests',
          ),
          SERVER_ID: config.serverId || '', // Database node ID for observability
          INSTANCE_ID: config.instanceId,
          INSTANCE_NAME: config.instanceName,
          CLOUD_PROVIDER: config.provider,
          CLUSTER_ID: config.clusterId,
          CLUSTER_NAME: config.clusterName,
          K3S_TOKEN: config.k3sToken,
          ...agentTokenEnv(config.k3sAgentToken),
          K3S_VERSION: config.k3sVersion || K3S_DEFAULT_VERSION,
          ...k3sArtifactEnv(config.k3sVersion || K3S_DEFAULT_VERSION),
          ...installedReleaseEnv(BOOTSTRAP_CONFIG.scriptsBaseUrl),
          ...fluiDnsWebhookEnv(config.clusterName),
          DEPLOY_OBSERVABILITY_STACK: config.deployObservabilityStack
            ? 'true'
            : 'false',
          AUTH_MODE: config.authMode || 'local',
          JWT_SECRET: config.jwtSecret || '',
          POSTGRES_PASSWORD: config.postgresPassword ?? '',
          REDIS_PASSWORD: config.redisPassword ?? '',
          FLUI_CA_PUBLIC_KEY: config.caPublicKey || '',
          ...serverIsolationEnv(config.serverIsolation),
          ...nameServersEnv(config.nameServers ?? DEFAULT_NAME_SERVERS),
          SSH_CA_PUBLIC_KEY: config.caPublicKey || '',
          SSH_CA_PRIVATE_KEY: controlCaPrivateKey(config),
          // Reserved before the node existed; only its key comes from the node.
          FLUI_WG_ADDRESS: config.wgAddress || '',
          FLUI_WG_CONTROL_PUBKEY: config.wgControl?.publicKey || '',
          FLUI_WG_CONTROL_ADDRESS: config.wgControl?.address || '',
          FLUI_WG_CONTROL_ENDPOINT: config.wgControl?.endpoint || '',
          FLUI_WG_MODE: config.wgMode || 'overlay',
          FLUI_WG_PEERS: encodeBootstrapPeers(config.wgPeers ?? []),
          // Multi-cluster observability
          OBSERVABILITY_CLUSTER_IP: config.controlClusterIp || '',
          DEPLOY_MONITORING_AGENT: config.deployMonitoringAgent
            ? 'true'
            : 'false',
          FLUI_API_ENDPOINT: fluiApiEndpoint,
          PRIVATE_IP: config.privateIp || '',
          FLUI_VNET_PROVIDER_RESOURCE_ID:
            config.envVnet?.vnetProviderResourceId || '',
          FLUI_VNET_PROVIDER: config.envVnet?.vnetProvider || '',
          FLUI_VNET_NAME: config.envVnet?.vnetName || '',
          FLUI_VNET_IP_RANGE: config.envVnet?.vnetIpRange || '',
          FLUI_SUBNET_PROVIDER_RESOURCE_ID:
            config.envVnet?.subnetProviderResourceId || '',
          FLUI_SUBNET_IP_RANGE: config.envVnet?.subnetIpRange || '',
          FLUI_SUBNET_TYPE: config.envVnet?.subnetType || '',
          FLUI_SUBNET_NETWORK_ZONE: config.envVnet?.networkZone || '',
          NIP_HOSTNAME_TOKEN: config.nipHostnameToken || '',
          // Flui shared storage (NFS+fscache architecture, see §14 of scaling doc)
          FLUI_SHARED_STORAGE_ENABLED: config.sharedStorage?.enabled
            ? 'true'
            : 'false',
          FLUI_SHARED_STORAGE_DEVICE:
            config.sharedStorage?.volumeDevicePath ?? '',
          FLUI_SHARED_STORAGE_VOLUME_GB: String(
            config.sharedStorage?.volumeSizeGb ?? 0,
          ),
          FLUI_NFS_ALLOWED_NETWORKS: nfsAllowedNetworks([
            ...(config.sharedStorage?.privateNetworks ?? []),
            config.envVnet?.subnetIpRange ?? '',
          ]),
          FLUI_LOCAL_STORAGE_DEVICE: this.resolveLocalStorage(
            config.localStorage,
          ).device,
          FLUI_LOCAL_STORAGE_SIZE_GB: String(
            this.resolveLocalStorage(config.localStorage).sizeGb,
          ),
          ...topologyEnv(config.topology),
        },
        config.hostFirewall,
        config.fluiAccessSources,
      );

      this.logger.debug(`Bootstrap script generated: ${script.length} bytes`);

      // VALIDATION: Check script size is within limits
      const MAX_SIZE = 32000; // Hetzner limit: 32 KiB
      if (script.length > MAX_SIZE) {
        throw new Error(
          `Bootstrap script exceeds Hetzner limit: ${script.length} bytes > ${MAX_SIZE} bytes`,
        );
      }
      this.logger.debug(`Script size OK: ${script.length} / ${MAX_SIZE} bytes`);

      return script;
    } catch (error) {
      this.logger.error(
        `Failed to generate master script: ${error.message}`,
        error.stack,
      );
      throw error;
    }
  }

  /**
   * Generate cloud-init script for K3s worker node
   * Uses bootstrap approach: generates minimal script that downloads from GitHub
   */
  async generateWorkerScript(config: K3sWorkerConfig): Promise<string> {
    try {
      this.logger.log(
        `Generating bootstrap worker script for cluster ${config.clusterName}`,
      );
      this.logger.debug(`Scripts URL: ${BOOTSTRAP_CONFIG.scriptsBaseUrl}`);

      // Generate bootstrap script that downloads and executes k3s-worker-init.sh from GitHub
      const script = this.generateBootstrapScript(
        'worker',
        {
          SCRIPTS_BASE_URL: BOOTSTRAP_CONFIG.scriptsBaseUrl,
          SERVER_ID: config.serverId || '', // Database node ID for observability
          INSTANCE_ID: config.instanceId,
          INSTANCE_NAME: config.instanceName,
          CLOUD_PROVIDER: config.provider,
          CLUSTER_ID: config.clusterId,
          CLUSTER_NAME: config.clusterName,
          ...joinEnv(config),
          ...agentTokenEnv(
            config.k3sRole === 'server' && !config.joinLater
              ? config.k3sAgentToken
              : undefined,
          ),
          FLUI_K3S_ROLE: config.k3sRole ?? 'agent',
          FLUI_SECRETS_ENCRYPTION: config.secretsEncryption ? 'true' : 'false',
          K3S_VERSION: config.k3sVersion || K3S_DEFAULT_VERSION,
          ...k3sArtifactEnv(config.k3sVersion || K3S_DEFAULT_VERSION),
          FLUI_CA_PUBLIC_KEY: config.caPublicKey || '',
          ...serverIsolationEnv(config.serverIsolation),
          ...nameServersEnv(config.nameServers ?? DEFAULT_NAME_SERVERS),
          // Multi-cluster observability
          OBSERVABILITY_CLUSTER_IP: config.controlClusterIp || '',
          PRIVATE_IP: config.privateIp || '',
          FLUI_WG_ADDRESS: config.wgAddress || '',
          FLUI_WG_CONTROL_PUBKEY: config.wgControl?.publicKey || '',
          FLUI_WG_CONTROL_ADDRESS: config.wgControl?.address || '',
          FLUI_WG_CONTROL_ENDPOINT: config.wgControl?.endpoint || '',
          FLUI_WG_MODE: config.wgMode || 'overlay',
          FLUI_WG_PEERS: encodeBootstrapPeers(config.wgPeers ?? []),
          // Flui shared storage (NFS+fscache, §14 of scaling doc)
          FLUI_SHARED_STORAGE_ENABLED: config.sharedStorage?.enabled
            ? 'true'
            : 'false',
          FLUI_SHARED_STORAGE_MASTER_IP:
            config.sharedStorage?.masterPrivateIp ?? '',
          FLUI_LOCAL_STORAGE_DEVICE: this.resolveLocalStorage(
            config.localStorage,
          ).device,
          FLUI_LOCAL_STORAGE_SIZE_GB: String(
            this.resolveLocalStorage(config.localStorage).sizeGb,
          ),
          ...topologyEnv(config.topology),
        },
        config.hostFirewall,
        config.fluiAccessSources,
      );

      this.logger.debug(`Bootstrap script generated: ${script.length} bytes`);

      // VALIDATION: Check script size is within limits
      const MAX_SIZE = 32000; // Hetzner limit: 32 KiB
      if (script.length > MAX_SIZE) {
        throw new Error(
          `Bootstrap script exceeds Hetzner limit: ${script.length} bytes > ${MAX_SIZE} bytes`,
        );
      }
      this.logger.debug(`Script size OK: ${script.length} / ${MAX_SIZE} bytes`);

      return script;
    } catch (error) {
      this.logger.error(
        `Failed to generate worker script: ${error.message}`,
        error.stack,
      );
      throw error;
    }
  }

  /**
   * Generate bootstrap script that downloads and executes K3s init script from GitHub
   */
  private generateBootstrapScript(
    type: 'master' | 'worker',
    vars: Record<string, string>,
    hostFirewall?: HostFirewallBoot,
    fluiAccessSources: string[] = [],
  ): string {
    const scriptName =
      type === 'master' ? 'k3s-master-init.sh' : 'k3s-worker-init.sh';

    // Log important observability variables
    if (vars.OBSERVABILITY_CLUSTER_IP) {
      this.logger.debug(
        `📝 Bootstrap script will export: OBSERVABILITY_CLUSTER_IP='${vars.OBSERVABILITY_CLUSTER_IP}'`,
      );
    } else {
      this.logger.debug(
        `📝 Bootstrap script will export: OBSERVABILITY_CLUSTER_IP='' (empty)`,
      );
    }

    this.logger.debug(
      `📝 Bootstrap script will export: DEPLOY_OBSERVABILITY_STACK='${vars.DEPLOY_OBSERVABILITY_STACK}'`,
    );

    // Export all variables. Coerce nullish to '' so a missing config field
    // doesn't blow up bootstrap script generation with a cryptic
    // "Cannot read properties of undefined (reading 'replaceAll')".
    const missingKeys: string[] = [];
    const exports = Object.entries(vars)
      .map(([key, value]) => {
        if (value === undefined || value === null) {
          missingKeys.push(key);
        }
        const safe = value == null ? '' : String(value);
        const escapedValue = safe.replaceAll("'", String.raw`'\''`);
        return `export ${key}='${escapedValue}'`;
      })
      .join('\n');
    if (missingKeys.length > 0) {
      this.logger.warn(
        `Bootstrap script vars were undefined/null: ${missingKeys.join(', ')} — exporting empty strings`,
      );
    }

    // Flui reaches a new node with certificates from the first minute: trusting
    // the CA comes before anything is downloaded, and no plain key is written.
    const caTrustBlock = vars.FLUI_CA_PUBLIC_KEY
      ? `
printf '%s\\n' "$FLUI_CA_PUBLIC_KEY" > /etc/ssh/trusted_user_ca_keys
chmod 644 /etc/ssh/trusted_user_ca_keys
grep -qE '^[[:space:]]*TrustedUserCAKeys[[:space:]]' /etc/ssh/sshd_config || echo 'TrustedUserCAKeys /etc/ssh/trusted_user_ca_keys' >> /etc/ssh/sshd_config
systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
`
      : '';

    const hostFirewallBlock = hostFirewall
      ? renderHostFirewallPreamble(hostFirewall.rules, {
          internalCidrs: hostFirewall.internalCidrs,
          ...overlayRulesetOptions(),
        })
      : '';

    return `#!/bin/bash
# Flui.cloud Bootstrap Script (${type})
# Downloads and executes ${scriptName} from GitHub
set -euo pipefail
# Configuration variables
${exports}
${caTrustBlock}${fluiAccessBootBlock(fluiAccessSources)}${hostFirewallBlock}
if [ -z "\${PRIVATE_IP:-}" ]; then
  PRIVATE_IP=$(ip -4 -o addr show 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | grep -E '^(10\\.|172\\.(1[6-9]|2[0-9]|3[01])\\.|192\\.168\\.)' | head -1 || true)
fi
export PRIVATE_IP="\${PRIVATE_IP:-}"
export FLUI_BOOTSTRAP_NODE_PRIVATE_IP="\${PRIVATE_IP:-}"
echo "[Bootstrap] PRIVATE_IP=\${PRIVATE_IP:-(unresolved)}"
${vars.K3S_AGENT_TOKEN ? AGENT_TOKEN_SETUP : AGENT_TOKEN_CLEAR}
# Download and execute K3s initialization script
echo "[Bootstrap] Downloading ${scriptName} from \${SCRIPTS_BASE_URL}..."
if ! curl -fsSL ${INSTALL_FETCH_OPTIONS} "\${SCRIPTS_BASE_URL}/${scriptName}" -o /tmp/${scriptName}; then
    echo "[Bootstrap] ERROR: Failed to download ${scriptName}"
    exit 1
fi

chmod +x /tmp/${scriptName}
echo "[Bootstrap] Executing ${scriptName}..."
if ! /tmp/${scriptName}; then
    echo "[Bootstrap] ERROR: ${scriptName} execution failed"
    exit 1
fi

echo "[Bootstrap] ${scriptName} completed successfully"
`;
  }
}
