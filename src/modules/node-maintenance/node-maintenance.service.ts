import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as k8s from '@kubernetes/client-node';
import {
  ClusterEntity,
  ClusterStatus,
} from '../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { PrometheusQueryService } from '../observability/services/prometheus-query.service';
import { isOpen } from '../infrastructure/maintenance/maintenance-window.core';
import {
  AGENT_PLAN,
  PLAN_CRD,
  SERVER_PLAN,
  SUC_NAMESPACE,
} from '../platform-updates/utils/k3s-plans.util';
import {
  baselineManifest,
  NodeRebootView,
  REBOOT_AGENT_PLAN,
  REBOOT_LABEL,
  REBOOT_SECRET,
  REBOOT_SERVER_PLAN,
  rebootManifest,
  rebootRound,
  WAS_SCHEDULABLE_ANNOTATION,
} from './node-maintenance.core';

const promString = (s: string) =>
  s.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`);

/**
 * Keeps every node's operating system patched and reboots the nodes that wait
 * for it, one at a time, inside the cluster's maintenance window.
 *
 * A cluster without a maintenance window is patched but never rebooted by
 * Flui; its nodes show as waiting for a reboot until someone sets one. A
 * cluster on servers the customer brings is left to the customer.
 */
@Injectable()
export class NodeMaintenanceService {
  private readonly logger = new Logger(NodeMaintenanceService.name);
  private running = false;

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly kube: KubernetesService,
    private readonly encryption: EncryptionService,
    private readonly metrics: PrometheusQueryService,
  ) {}

  private get enabled(): boolean {
    return (process.env.FLUI_NODE_MAINTENANCE ?? 'on') !== 'off';
  }

  private get rebootsEnabled(): boolean {
    return (process.env.FLUI_NODE_REBOOTS ?? 'window') !== 'off';
  }

  @Cron(process.env.FLUI_NODE_MAINTENANCE_CRON || '23 * * * *')
  async tick(): Promise<void> {
    if (!this.enabled || this.running) return;
    this.running = true;
    try {
      const clusters = await this.clusters.find({
        where: { status: ClusterStatus.READY },
        relations: ['nodes'],
      });
      for (const cluster of clusters) {
        if (!cluster.kubeconfigEncrypted || cluster.provider === 'byos')
          continue;
        try {
          await this.reconcile(cluster, new Date());
        } catch (error) {
          this.logger.warn(
            `Node maintenance skipped on ${cluster.name}: ${(error as Error).message}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }

  async reconcile(cluster: ClusterEntity, now: Date): Promise<void> {
    const kubeconfig = this.encryption.decrypt(
      cluster.kubeconfigEncrypted as string,
    );
    const crd = await this.kube.readObject(
      kubeconfig,
      'apiextensions.k8s.io/v1',
      'CustomResourceDefinition',
      PLAN_CRD,
    );
    if (!crd) return;

    await this.kube.applyManifest(kubeconfig, baselineManifest(now));
    if (!this.rebootsEnabled) return;

    const nodes = await this.kube.listNodes(kubeconfig);
    const waiting = await this.nodesWaitingForReboot(cluster);
    const round = rebootRound({
      windowOpen: cluster.maintenanceWindow
        ? isOpen(cluster.maintenanceWindow, now)
        : false,
      otherUpgradeRunning: await this.k3sUpgradeRunning(kubeconfig),
      nodes: nodes.map((n) => this.viewOf(n, waiting)),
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
  }

  /** Node names whose operating system waits for a reboot, from the node status metric. */
  private async nodesWaitingForReboot(
    cluster: ClusterEntity,
  ): Promise<Set<string>> {
    const result = await this.metrics.queryInstant(
      `max by (server_id) (flui_node_reboot_required{cluster_id="${promString(cluster.id)}"}) == 1`,
    );
    const byId = new Map(
      (cluster.nodes ?? []).map((n) => [n.id, n.serverName]),
    );
    const names = new Set<string>();
    for (const sample of result.data?.result ?? []) {
      const name = byId.get(sample.metric?.server_id ?? '');
      if (name) names.add(name);
    }
    return names;
  }

  private viewOf(node: k8s.V1Node, waiting: Set<string>): NodeRebootView {
    const name = node.metadata?.name ?? '';
    const was = node.metadata?.annotations?.[WAS_SCHEDULABLE_ANNOTATION];
    return {
      name,
      rebootRequired: waiting.has(name),
      marked: node.metadata?.labels?.[REBOOT_LABEL] === 'true',
      unschedulable: node.spec?.unschedulable === true,
      wasSchedulable: was === undefined ? null : was === 'true',
    };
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
