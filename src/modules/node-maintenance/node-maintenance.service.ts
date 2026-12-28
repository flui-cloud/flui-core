import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThan, Repository } from 'typeorm';
import * as k8s from '@kubernetes/client-node';
import {
  ClusterEntity,
  ClusterStatus,
} from '../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { PrometheusQueryService } from '../observability/services/prometheus-query.service';
import {
  isOpen,
  nextOpening,
} from '../infrastructure/maintenance/maintenance-window.core';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../infrastructure/servers/entities/infrastructure-operations.entity';
import {
  RebootRoundRecord,
  advanceRound,
  roundOutcome,
  roundProgress,
} from './reboot-round.core';
import {
  ISOLATION_METRIC,
  serverIsolationChoice,
} from './server-isolation.core';
import {
  NodeMaintenanceView,
  ServerSamples,
  clusterIsolation,
  nodeMaintenanceRows,
} from './node-status.core';
import {
  AGENT_PLAN,
  PLAN_CRD,
  SERVER_PLAN,
  SUC_NAMESPACE,
} from '../platform-updates/utils/k3s-plans.util';
import {
  MEMORY_PROTECTION_LABEL,
  memoryRequestedByNode,
  protectionCheck,
} from './memory-protection.core';
import {
  baselineManifest,
  memoryProtectionManifest,
  nodeRebootView,
  REBOOT_AGENT_PLAN,
  REBOOT_LABEL,
  REBOOT_SECRET,
  REBOOT_SERVER_PLAN,
  rebootManifest,
  rebootRound,
  WAS_SCHEDULABLE_ANNOTATION,
} from './node-maintenance.core';

const CONTROL_PLANE_LABEL = 'node-role.kubernetes.io/control-plane';

const NEW_CLUSTER_MS = 2 * 60 * 60 * 1000;

const promString = (s: string) =>
  s.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`);

/**
 * Keeps every node's operating system patched and reboots the nodes that wait
 * for it, one at a time, inside the cluster's maintenance window.
 *
 * A cluster without a maintenance window is patched but never rebooted by
 * Flui; its nodes show as waiting for a reboot until someone sets one. On
 * servers the customer brings the same holds: the baseline is the state
 * Flui's own install already left them in, and the switch and the window stay
 * the customer's choice. A cluster whose kubeconfig Flui does not hold (a
 * control cluster installed from a laptop) is skipped, since the plans run
 * through it.
 */
@Injectable()
export class NodeMaintenanceService {
  private readonly logger = new Logger(NodeMaintenanceService.name);
  private running = false;
  private starting: Promise<void> | null = null;
  private readonly started = new Set<string>();

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly kube: KubernetesService,
    private readonly encryption: EncryptionService,
    private readonly metrics: PrometheusQueryService,
    @Optional()
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations?: Repository<InfrastructureOperationEntity>,
  ) {}

  private get enabled(): boolean {
    return (process.env.FLUI_NODE_MAINTENANCE ?? 'on') !== 'off';
  }

  private get rebootsEnabled(): boolean {
    return (process.env.FLUI_NODE_REBOOTS ?? 'window') !== 'off';
  }

  private get memoryProtectionEnabled(): boolean {
    return (process.env.FLUI_MEMORY_PROTECTION ?? 'on') !== 'off';
  }

  @Cron(process.env.FLUI_NODE_MAINTENANCE_CRON || '23 * * * *')
  async tick(): Promise<void> {
    if (!this.enabled || this.running) return;
    this.running = true;
    try {
      await this.starting?.catch(() => undefined);
      const clusters = await this.clusters.find({
        where: { status: ClusterStatus.READY },
        relations: ['nodes'],
      });
      for (const cluster of clusters) {
        await this.pass(cluster);
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * A new cluster does not wait for the hourly pass: until its servers have
   * reported once, nothing that needs them kept apart can run on it.
   */
  @Cron('30 * * * * *')
  async startNew(): Promise<void> {
    if (!this.enabled || this.running || this.starting) return;
    this.starting = this.passOverNew();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async passOverNew(): Promise<void> {
    const fresh = await this.clusters.find({
      where: {
        status: ClusterStatus.READY,
        createdAt: MoreThan(new Date(Date.now() - NEW_CLUSTER_MS)),
      },
      relations: ['nodes'],
    });
    for (const cluster of fresh) {
      if (this.started.has(cluster.id)) continue;
      if (await this.pass(cluster)) this.started.add(cluster.id);
    }
  }

  private async pass(cluster: ClusterEntity): Promise<boolean> {
    if (!cluster.kubeconfigEncrypted) return false;
    try {
      return await this.reconcile(cluster, new Date());
    } catch (error) {
      this.logger.warn(
        `Node maintenance skipped on ${cluster.name}: ${(error as Error).message}`,
      );
      return false;
    }
  }

  /** False where nothing could be applied yet: the cluster lacks what carries it. */
  async reconcile(cluster: ClusterEntity, now: Date): Promise<boolean> {
    const kubeconfig = this.encryption.decrypt(
      cluster.kubeconfigEncrypted as string,
    );
    const crd = await this.kube.readObject(
      kubeconfig,
      'apiextensions.k8s.io/v1',
      'CustomResourceDefinition',
      PLAN_CRD,
    );
    if (!crd) return false;

    await this.kube.applyManifest(
      kubeconfig,
      baselineManifest(now, {
        securityUpdates: cluster.metadata?.securityUpdates !== 'off',
        serverIsolation: serverIsolationChoice(cluster.metadata),
        chosenAt: cluster.metadata?.nodeChoiceAt,
      }),
    );
    const nodes = await this.kube.listNodes(kubeconfig);
    const roomy = await this.protectMemory(cluster, kubeconfig, nodes);
    if (!this.rebootsEnabled) return true;

    const waiting = await this.nodesWaitingForReboot(cluster);
    for (const name of await this.nodesWithFlag(
      cluster,
      'flui_node_k3s_restart_required',
    )) {
      if (roomy.has(name)) waiting.add(name);
    }
    const windowOpen = cluster.maintenanceWindow
      ? isOpen(cluster.maintenanceWindow, now)
      : false;
    const round = rebootRound({
      windowOpen,
      otherUpgradeRunning: await this.k3sUpgradeRunning(kubeconfig),
      nodes: nodes.map((n) => nodeRebootView(n, waiting)),
    });

    for (const step of round.steps) {
      if (step.kind === 'mark') {
        await this.patchNode(kubeconfig, step.node, {
          labels: { [REBOOT_LABEL]: 'true' },
          annotations: {
            [WAS_SCHEDULABLE_ANNOTATION]: String(step.wasSchedulable),
          },
        });
        this.logger.log(
          `${cluster.name}/${step.node} will reboot in this window`,
        );
      } else if (step.kind === 'unmark') {
        await this.patchNode(kubeconfig, step.node, {
          labels: { [REBOOT_LABEL]: null },
          annotations: { [WAS_SCHEDULABLE_ANNOTATION]: null },
        });
      } else {
        await this.kube.uncordonNode(kubeconfig, step.node);
        this.logger.log(
          `${cluster.name}/${step.node} put back after the window`,
        );
      }
    }

    if (round.plans) {
      await this.kube.applyManifest(kubeconfig, rebootManifest(now));
    } else {
      for (const name of [REBOOT_SERVER_PLAN, REBOOT_AGENT_PLAN]) {
        await this.kube.deleteObject(
          kubeconfig,
          'upgrade.cattle.io/v1',
          'Plan',
          name,
          SUC_NAMESPACE,
        );
      }
      await this.kube.deleteObject(
        kubeconfig,
        'v1',
        'Secret',
        REBOOT_SECRET,
        SUC_NAMESPACE,
      );
    }
    await this.recordRound(cluster, kubeconfig, waiting, windowOpen);
    return true;
  }

  /**
   * Keeps one operation per round of reboots, node by node, so `flui operation`
   * shows which node waits, which reboots, which came back and which the window
   * closed on.
   */
  private async recordRound(
    cluster: ClusterEntity,
    kubeconfig: string,
    waiting: Set<string>,
    windowOpen: boolean,
  ): Promise<void> {
    if (!this.operations) return;
    const nodes = (await this.kube.listNodes(kubeconfig)).map((n) => {
      const view = nodeRebootView(n, waiting);
      return {
        name: view.name,
        marked: view.marked,
        schedulable: !view.unschedulable,
        rebootRequired: view.rebootRequired,
      };
    });
    const active = await this.operations.findOne({
      where: {
        operationType: OperationType.NODE_REBOOT_ROUND,
        resourceId: cluster.id,
        status: OperationStatus.IN_PROGRESS,
      },
    });
    if (!active && !nodes.some((n) => n.marked)) return;
    const round = advanceRound(
      (active?.metadata as { round?: RebootRoundRecord })?.round ?? null,
      nodes,
      windowOpen,
    );
    const op =
      active ??
      this.operations.create({
        operationType: OperationType.NODE_REBOOT_ROUND,
        status: OperationStatus.IN_PROGRESS,
        resourceType: 'cluster',
        resourceId: cluster.id,
        resourceName: cluster.name,
        startedAt: new Date(),
        totalSteps: 1,
        currentStepIndex: 0,
        currentStepProgress: 0,
        progress: 0,
        metadata: {} as never,
      });
    op.metadata = { ...op.metadata, round } as never;
    op.progress = roundProgress(round);
    const outcome = roundOutcome(round);
    if (outcome !== 'running') {
      op.status =
        outcome === 'completed'
          ? OperationStatus.COMPLETED
          : OperationStatus.FAILED;
      op.completedAt = new Date();
      if (outcome === 'stopped') {
        const stopped = Object.entries(round.nodes)
          .filter(([, state]) => state === 'stopped')
          .map(([name]) => name);
        op.errorMessage = `The window closed before ${stopped.join(', ')} rebooted; they wait for the next one.`;
      }
    }
    await this.operations.save(op);
  }

  /** Each node's updates, pending reboot and last boot, with the cluster's switch and window. */
  async view(
    clusterId: string,
    now = new Date(),
  ): Promise<NodeMaintenanceView> {
    const cluster = await this.clusters.findOne({
      where: { id: clusterId },
      relations: ['nodes'],
    });
    if (!cluster) throw new NotFoundException(`Cluster ${clusterId} not found`);
    const byServer = async (metric: string): Promise<ServerSamples> => {
      const result = await this.metrics
        .queryInstant(
          `max by (node) (${metric}{cluster_id="${promString(cluster.id)}"})`,
        )
        .catch(() => null);
      const out: ServerSamples = {};
      for (const sample of result?.data?.result ?? []) {
        const node = sample.metric?.node;
        if (node) out[node] = Number.parseFloat(sample.value?.[1] ?? 'NaN');
      }
      return out;
    };
    const [
      updates,
      reboot,
      since,
      packages,
      boot,
      memory,
      k3sRestart,
      isolation,
    ] = await Promise.all([
      byServer('flui_node_security_updates_enabled'),
      byServer('flui_node_reboot_required'),
      byServer('flui_node_reboot_required_since_seconds'),
      byServer('flui_node_reboot_packages'),
      byServer('node_boot_time_seconds'),
      byServer('flui_node_memory_protection'),
      byServer('flui_node_k3s_restart_required'),
      byServer(ISOLATION_METRIC),
    ]);
    const kube: Record<string, { marked: boolean; schedulable: boolean }> = {};
    if (cluster.kubeconfigEncrypted) {
      const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
      const nodes = await this.kube.listNodes(kubeconfig).catch(() => []);
      for (const n of nodes) {
        kube[n.metadata?.name ?? ''] = {
          marked: n.metadata?.labels?.[REBOOT_LABEL] === 'true',
          schedulable: n.spec?.unschedulable !== true,
        };
      }
    }
    const next = cluster.maintenanceWindow
      ? nextOpening(cluster.maintenanceWindow, now)
      : null;
    return {
      securityUpdates:
        cluster.metadata?.securityUpdates === 'off' ? 'off' : 'on',
      window: cluster.maintenanceWindow ?? null,
      nextWindow: next ? next.toISOString() : null,
      serverIsolation: clusterIsolation(
        serverIsolationChoice(cluster.metadata),
        [
          ...new Set([
            ...(cluster.nodes ?? []).map((n) => n.serverName),
            ...Object.keys(kube),
          ]),
        ],
        isolation,
      ),
      nodes: nodeMaintenanceRows(
        (cluster.nodes ?? []).map((n) => ({
          id: n.id,
          serverName: n.serverName,
        })),
        {
          updates,
          reboot,
          since,
          packages,
          boot,
          memory,
          k3sRestart,
          isolation,
        },
        kube,
      ),
    };
  }

  /**
   * Turns the operating system's own security updates on or off on every node
   * of a cluster, now rather than at the next hourly pass. Off is a choice the
   * alerts keep showing: a node not installing security updates is reported.
   */
  async setSecurityUpdates(
    clusterId: string,
    enabled: boolean,
  ): Promise<NodeMaintenanceView> {
    return this.setOnEveryNode(
      clusterId,
      { securityUpdates: enabled ? 'on' : 'off' },
      'updates',
    );
  }

  /**
   * Keeps the pods of each server of a cluster apart over IPv6 too, or stops
   * doing it. On a cluster older than this only a person turns it on.
   */
  async setServerIsolation(
    clusterId: string,
    enabled: boolean,
  ): Promise<NodeMaintenanceView> {
    return this.setOnEveryNode(
      clusterId,
      { serverIsolation: enabled ? 'on' : 'off' },
      'isolation',
    );
  }

  private async setOnEveryNode(
    clusterId: string,
    choice: Record<string, 'on' | 'off'>,
    what: string,
  ): Promise<NodeMaintenanceView> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (!cluster) throw new NotFoundException(`Cluster ${clusterId} not found`);
    if (!cluster.kubeconfigEncrypted) {
      throw new BadRequestException(
        `Flui does not hold the kubeconfig of ${cluster.name}, so it cannot reach its nodes to change their ${what}.`,
      );
    }
    cluster.metadata = {
      ...cluster.metadata,
      ...choice,
      nodeChoiceAt: Math.floor(Date.now() / 1000),
    };
    await this.clusters.save(cluster);
    if (cluster.status === ClusterStatus.READY) {
      await this.reconcile(cluster, new Date()).catch((error) =>
        this.logger.warn(
          `The choice about ${what} is saved for ${cluster.name}, applied at the next pass: ${(error as Error).message}`,
        ),
      );
    }
    return this.view(clusterId);
  }

  /**
   * The nodes the cluster's next window restarts, as the reboot round would
   * pick them: none when Flui does not restart nodes on this cluster at all.
   */
  async plannedRestarts(
    cluster: ClusterEntity,
  ): Promise<{ reboots: string[]; softwareRestarts: string[] }> {
    const none = { reboots: [], softwareRestarts: [] };
    if (
      !this.enabled ||
      !this.rebootsEnabled ||
      !cluster.maintenanceWindow?.slots?.length ||
      !cluster.kubeconfigEncrypted ||
      cluster.status !== ClusterStatus.READY
    ) {
      return none;
    }
    const [reboot, software] = await Promise.all([
      this.nodesWaitingForReboot(cluster),
      this.memoryProtectionEnabled
        ? this.nodesWithFlag(cluster, 'flui_node_k3s_restart_required')
        : Promise.resolve(new Set<string>()),
    ]);
    return {
      reboots: [...reboot],
      softwareRestarts: [...software].filter((name) => !reboot.has(name)),
    };
  }

  /**
   * Node names whose operating system waits for a reboot, from the node status
   * metric. The metrics agent labels node series with `node`, the Kubernetes
   * node name, which is the server name Flui records.
   */
  private nodesWaitingForReboot(cluster: ClusterEntity): Promise<Set<string>> {
    return this.nodesWithFlag(cluster, 'flui_node_reboot_required');
  }

  private async nodesWithFlag(
    cluster: ClusterEntity,
    metric: string,
  ): Promise<Set<string>> {
    const result = await this.metrics.queryInstant(
      `max by (node) (${metric}{cluster_id="${promString(cluster.id)}"}) == 1`,
    );
    const names = new Set<string>();
    for (const sample of result.data?.result ?? []) {
      if (sample.metric?.node) names.add(sample.metric.node);
    }
    return names;
  }

  /** Only the nodes it marks get the protection and a K3s restart; the others say why. */
  private async protectMemory(
    cluster: ClusterEntity,
    kubeconfig: string,
    nodes: k8s.V1Node[],
  ): Promise<Set<string>> {
    const roomy = new Set<string>();
    if (!this.memoryProtectionEnabled) return roomy;
    const { coreApi } = this.kube.getKubeClient(kubeconfig);
    const pods = await coreApi.listPodForAllNamespaces();
    const requested = memoryRequestedByNode(pods.items ?? []);
    for (const node of nodes) {
      const name = node.metadata?.name ?? '';
      const check = protectionCheck({
        role:
          node.metadata?.labels?.[CONTROL_PLANE_LABEL] === 'true'
            ? 'server'
            : 'agent',
        capacityMemory: node.status?.capacity?.memory,
        requestedBytes: requested.get(name) ?? 0,
      });
      if (!check.fits) {
        this.logger.warn(
          `${cluster.name}/${name} keeps running without the memory protection: its pods reserve ${check.requestedMi} MiB, more than the ${check.allocatableMi} MiB it would leave them`,
        );
        continue;
      }
      roomy.add(name);
      if (node.metadata?.labels?.[MEMORY_PROTECTION_LABEL] !== 'on') {
        await this.patchNode(kubeconfig, name, {
          labels: { [MEMORY_PROTECTION_LABEL]: 'on' },
        });
      }
    }
    await this.kube.applyManifest(kubeconfig, memoryProtectionManifest());
    return roomy;
  }

  private async patchNode(
    kubeconfig: string,
    name: string,
    metadata: Record<string, Record<string, string | null>>,
  ): Promise<void> {
    await this.kube.mergePatchObject(kubeconfig, {
      apiVersion: 'v1',
      kind: 'Node',
      metadata: { name, ...metadata },
    });
  }

  private async k3sUpgradeRunning(kubeconfig: string): Promise<boolean> {
    const { batchApi } = this.kube.getKubeClient(kubeconfig);
    const jobs = await batchApi.listNamespacedJob({
      namespace: SUC_NAMESPACE,
      labelSelector: `upgrade.cattle.io/plan in (${SERVER_PLAN},${AGENT_PLAN})`,
    });
    return (jobs.items ?? []).some((j) => (j.status?.active ?? 0) > 0);
  }
}
