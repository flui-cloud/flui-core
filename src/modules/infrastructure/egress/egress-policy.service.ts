import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
} from '../clusters/entities/cluster.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { KubernetesService } from '../shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import {
  EGRESS_POLICY_NAME,
  EgressPolicy,
  EgressPort,
  buildEgressNetworkPolicy,
  SANDBOX_LABEL,
  WORKSPACE_LABEL,
  clusterInternalCidrs,
  guestExceptions,
  describeEgress,
  isSystemNamespace,
  normalizeEgressPorts,
} from './egress-policy.core';
import { Cron } from '@nestjs/schedule';
import { loadSandboxConfig } from '../../sandbox/sandbox.config';

export interface EgressReconcileResult {
  applied: string[];
  failed: Array<{ namespace: string; error: string }>;
}

export interface EgressView {
  open: boolean;
  ports: EgressPort[];
  summary: string;
}

function toView(policy: EgressPolicy | null, guest = false): EgressView {
  return {
    open: !policy,
    ports: policy?.ports ?? [],
    summary: describeEgress(policy, guest),
  };
}

/**
 * The cluster's rule for traffic leaving it, written into every namespace that
 * holds applications. Platform namespaces are never touched: the platform's
 * own mail, updates and overlay must not depend on what an administrator
 * allows applications to do.
 */
@Injectable()
export class EgressPolicyService {
  private readonly logger = new Logger(EgressPolicyService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  async policyOf(clusterId: string): Promise<EgressPolicy | null> {
    const cluster = await this.clusters.findOne({
      where: { id: clusterId },
      select: ['id', 'egressPolicy'],
    });
    if (!cluster) throw new NotFoundException(`Cluster ${clusterId} not found`);
    return cluster.egressPolicy ?? null;
  }

  async view(clusterId: string): Promise<EgressView> {
    return toView(await this.policyOf(clusterId));
  }

  async viewForApplication(appId: string): Promise<EgressView> {
    const app = await this.applications.findOne({
      where: { id: appId },
      select: ['id', 'clusterId'],
    });
    if (!app?.clusterId) {
      throw new NotFoundException(`Application ${appId} not found`);
    }
    return toView(
      await this.policyOf(app.clusterId),
      app.clusterId === loadSandboxConfig().clusterId,
    );
  }

  async change(
    clusterId: string,
    ports: EgressPort[] | null,
  ): Promise<
    EgressView & { applied: number; failed: EgressReconcileResult['failed'] }
  > {
    const { policy, applied, failed } = await this.setPolicy(clusterId, ports);
    return { ...toView(policy), applied: applied.length, failed };
  }

  async setPolicy(
    clusterId: string,
    ports: EgressPort[] | null,
  ): Promise<{ policy: EgressPolicy | null } & EgressReconcileResult> {
    const policy = ports ? { ports: normalizeEgressPorts(ports) } : null;
    await this.policyOf(clusterId);
    await this.clusters.update(clusterId, { egressPolicy: policy });
    return { policy, ...(await this.reconcile(clusterId)) };
  }

  /**
   * Writes the rule into one namespace, or removes it where the rule is open.
   * Throws on failure: a deploy that went ahead without the fence would run
   * unrestricted under a rule that says otherwise.
   */
  async applyTo(
    kubeconfig: string,
    clusterId: string,
    namespace: string,
    isolated: boolean,
    alsoOut: string[] = [],
  ): Promise<void> {
    const manifest = buildEgressNetworkPolicy(
      namespace,
      await this.policyOf(clusterId),
      {
        isolated,
        internalCidrs: clusterInternalCidrs(process.env.FLUI_SUBNET_IP_RANGE),
        ...(isolated && {
          exceptions: guestExceptions(
            [
              ...(await this.k8s.listNodeAddresses(kubeconfig)),
              ...(await this.recordedNodeAddresses(clusterId)),
              ...alsoOut,
            ],
            process.env.FLUI_WG_POOL,
          ),
        }),
      },
    );
    if (manifest) {
      await this.k8s.applyManifest(kubeconfig, manifest);
    } else {
      await this.k8s.deleteResource(
        kubeconfig,
        'NetworkPolicy',
        EGRESS_POLICY_NAME,
        namespace,
      );
    }
  }

  /**
   * Every server of the installation, whatever its cluster. Between clusters
   * some doors are open to the servers themselves, and what runs on one leaves
   * with its address.
   */
  async everyServer(): Promise<string[]> {
    const clusters = await this.clusters.find({
      select: { id: true },
      order: { id: 'ASC' },
    });
    const all = await Promise.all(
      clusters.map(({ id }) => this.recordedNodeAddresses(id)),
    );
    return [...new Set(all.flat())].sort((a, b) => a.localeCompare(b));
  }

  /**
   * The nodes' public addresses as Flui recorded them. A node registered on a
   * private network or on the overlay reports only that address to the
   * cluster, yet its host services answer on the public one too.
   */
  private async recordedNodeAddresses(clusterId: string): Promise<string[]> {
    const cluster = await this.clusters.findOne({
      where: { id: clusterId },
      relations: ['nodes'],
    });
    const byosHost = (metadata: unknown) =>
      (metadata as { byos?: { host?: string } } | null | undefined)?.byos?.host;
    return [
      cluster?.masterIpAddress,
      byosHost(cluster?.metadata),
      ...(cluster?.nodes ?? []).flatMap((node) => [
        node.ipAddress,
        byosHost(node.metadata),
      ]),
    ].filter((address): address is string => !!address);
  }

  /**
   * The guests' fence names the cluster's nodes, and nodes come and go with
   * scaling: the guest cluster's areas are brought up to date on a schedule.
   */
  @Cron('*/10 * * * *')
  async keepGuestFenceCurrent(): Promise<void> {
    const clusterId = loadSandboxConfig().clusterId;
    if (!clusterId) return;
    // The setting outlives the cluster it names; one that is gone never answers.
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (!cluster || cluster.status === ClusterStatus.DELETED) return;
    try {
      await this.reconcile(clusterId);
    } catch (error) {
      this.logger.warn(
        `Could not bring the guest areas' outbound rule up to date: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async reconcile(clusterId: string): Promise<EgressReconcileResult> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (!cluster?.kubeconfigEncrypted) {
      throw new NotFoundException(
        `Cluster ${clusterId} not found or kubeconfig missing`,
      );
    }
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);

    const rows = await this.applications.find({
      where: { clusterId, systemProtected: Not(true), deletedAt: IsNull() },
      select: ['id', 'k8sNamespace'],
    });
    const areas = [
      ...(await this.k8s.listNamespaces(kubeconfig, `${SANDBOX_LABEL}=true`)),
      ...(await this.k8s.listNamespaces(kubeconfig, WORKSPACE_LABEL)),
    ];
    const namespaces = new Set<string>([
      ...rows.map((r) => r.k8sNamespace).filter(Boolean),
      ...areas.map((ns) => ns.metadata?.name).filter(Boolean),
    ]);

    const result: EgressReconcileResult = { applied: [], failed: [] };
    const everyServer = await this.everyServer();
    for (const namespace of [...namespaces].sort((a, b) =>
      a.localeCompare(b),
    )) {
      try {
        const ns = await this.k8s.getResource(
          kubeconfig,
          'Namespace',
          namespace,
        );
        if (!ns || ns.metadata?.deletionTimestamp) continue;
        const labels: Record<string, string> = ns.metadata?.labels ?? {};
        if (isSystemNamespace(labels)) continue;
        await this.applyTo(
          kubeconfig,
          clusterId,
          namespace,
          labels[SANDBOX_LABEL] === 'true' || !!labels[WORKSPACE_LABEL],
          labels[WORKSPACE_LABEL] ? everyServer : [],
        );
        result.applied.push(namespace);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Egress rule not written in ${namespace}: ${message}`);
        result.failed.push({ namespace, error: message });
      }
    }
    return result;
  }
}
