import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { PROJECT_NAMESPACE_PREFIX } from '../../applications/utils/k8s-namespace.util';
import type { InstanceRuntime } from '../../applications/utils/runtime-rules';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import {
  INSTANCE_LABEL,
  SANDBOX_LABEL,
  UNTRUSTED_LABEL,
} from '../../infrastructure/egress/egress-policy.core';
import { EgressPolicyService } from '../../infrastructure/egress/egress-policy.service';
import { InstallationAddressesService } from '../../infrastructure/egress/installation-addresses.service';
import { ServerIsolationService } from '../../node-maintenance/server-isolation.service';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { PROJECT_LABEL } from '../../projects/project-spaces.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import {
  INSTANCE_SHARED_NAME,
  SharedTarget,
  buildInstanceFence,
  buildInstanceLimits,
  buildPublishedPort,
  buildSharedDependencies,
  buildTokenlessAccount,
  dataJobsLeftOut,
  leavesOutDataJobs,
  publishedPolicyName,
} from '../core/instance-space.manifest';
import { opensToAnybody } from '../core/instance-settings.core';
import {
  StackInstanceState,
  isWanted,
} from '../core/stack-instance-state.core';
import { isProtected } from '../addresses/instance-addresses.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import {
  instanceLeaving,
  instanceNotFound,
  instanceNotIsolated,
  instanceOnIpv6,
  instanceSharedElsewhere,
  instanceSharedRefusal,
  instanceSpaceNotReady,
} from '../stack-errors';

/** A dependency the stack shares: the service of a permanent application. */
export interface SharedDependencyAddress {
  namespace: string;
  service: string;
  /**
   * The caller has checked that this instance may use something of another
   * project. Without it only the instance's own project is opened.
   */
  fromAnotherProject?: true;
}

export interface InstanceSpaceRequest {
  /** The only things outside the instance, and on its cluster, it may reach. */
  shared?: SharedDependencyAddress[];
  /**
   * Code nobody vouched for: no way out to the internet, no container that
   * asks for more than the baseline, and only on servers that keep their pods
   * apart over IPv6 too. Kept once set. A space of its own is still no boundary
   * to rely on for it, since it shares the servers.
   */
  untrusted?: boolean;
}

export interface PreparedSpace {
  /** What the person who asked for the instance should know about it. */
  warnings: string[];
  /** It is closed to the internet for good, also when that was asked for an earlier version. */
  untrusted: boolean;
}

export const INSTANCE_NOT_ISOLATED_WARNING =
  'The servers of this cluster do not keep applications on the same server apart over IPv6, so the code of this temporary instance could reach the others there. Turn on server isolation for the cluster to close it.';

export type PublishedEndpoint = Pick<
  AppEndpointEntity,
  | 'id'
  | 'applicationId'
  | 'fqdn'
  | 'k8sNamespace'
  | 'k8sServicePort'
  | 'gatewayConfig'
>;

/** How long a fence is left alone while nothing it depends on changes. */
const RENEW_AFTER_MS = 10 * 60 * 1000;

/**
 * The space of a temporary instance: closed before anything runs in it, and
 * kept closed while servers come and go.
 */
@Injectable()
export class InstanceSpaceService {
  private readonly logger = new Logger(InstanceSpaceService.name);
  private readonly renewed = new Map<string, { servers: string; at: number }>();
  private readonly renewing = new Set<string>();

  constructor(
    @InjectRepository(StackInstanceEntity)
    private readonly instances: Repository<StackInstanceEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly k8s: KubernetesService,
    private readonly egress: EgressPolicyService,
    private readonly encryption: EncryptionService,
    private readonly installation: InstallationAddressesService,
    private readonly isolation: ServerIsolationService,
  ) {}

  /**
   * Makes the space of an instance, or brings it to what is asked now. Safe to
   * repeat. It throws as soon as one part cannot be written, and nothing of the
   * instance may be started until it has returned.
   */
  async prepare(
    instanceId: string,
    request: InstanceSpaceRequest = {},
  ): Promise<PreparedSpace> {
    const instance = await this.wanted(instanceId);
    const { namespace, clusterId } = instance;
    const kubeconfig = await this.kubeconfigOf(clusterId);
    const isolated = await this.isolation.confirmedOn(clusterId, kubeconfig);
    if (request.untrusted && !isolated) throw instanceNotIsolated();
    await this.assertFenceHolds(kubeconfig);

    await this.makeSpace(kubeconfig, instance);
    const labels = await this.ownLabels(kubeconfig, namespace, instance.id);
    if (labels[UNTRUSTED_LABEL] === 'true') {
      if (!isolated) throw instanceNotIsolated();
    } else if (request.untrusted) {
      const strict = {
        [UNTRUSTED_LABEL]: 'true',
        'pod-security.kubernetes.io/enforce': 'baseline',
      };
      await this.k8s.mergePatchObject(kubeconfig, {
        apiVersion: 'v1',
        kind: 'Namespace',
        metadata: { name: namespace, labels: strict },
      });
      Object.assign(labels, strict);
    }

    await this.close(kubeconfig, clusterId, namespace, labels);
    await this.openShared(kubeconfig, instance, request.shared ?? []);
    await this.limit(kubeconfig, instance);
    await this.wanted(instanceId);
    return {
      warnings: isolated ? [] : [INSTANCE_NOT_ISOLATED_WARNING],
      untrusted: labels[UNTRUSTED_LABEL] === 'true',
    };
  }

  /**
   * For a deploy into an instance: the space is this instance's, closed and
   * limited, or nothing starts. Its rules are written again, since they may
   * have been touched.
   */
  async confirm(
    kubeconfig: string,
    namespace: string,
    instanceId: string,
  ): Promise<{
    runtime: InstanceRuntime;
    spaceLabels: Record<string, string>;
  }> {
    const instance = await this.wanted(instanceId);
    if (instance.namespace !== namespace) throw instanceSpaceNotReady();
    const labels = await this.ownLabels(kubeconfig, namespace, instanceId);
    const untrusted = labels[UNTRUSTED_LABEL] === 'true';
    if (
      untrusted &&
      !(await this.isolation.confirmedOn(instance.clusterId, kubeconfig))
    ) {
      throw instanceNotIsolated();
    }
    await this.close(kubeconfig, instance.clusterId, namespace, labels);
    await this.limit(kubeconfig, instance);
    await this.wanted(instanceId);
    return { runtime: { untrusted }, spaceLabels: labels };
  }

  /**
   * Lets the platform's proxy in to the port of a public address; nothing to do
   * outside an instance. Asked right before the route is written, so refusing
   * an address without a sign-in here keeps it from ever being one, unless its
   * instance was made to be open to anybody.
   */
  async openPublished(
    kubeconfig: string,
    endpoint: PublishedEndpoint,
  ): Promise<void> {
    if (!(await this.isInInstance(endpoint.applicationId))) return;
    if (
      !isProtected(endpoint.gatewayConfig) &&
      !(await this.isOpenToAnybody(endpoint.applicationId))
    ) {
      throw new Error(
        `${endpoint.fqdn} belongs to a temporary instance and does not ask for a sign-in, so it stays closed.`,
      );
    }
    // Read now: it may have been closed after whoever asks began.
    const closed = await this.applications.manager.exists(AppEndpointEntity, {
      where: { id: endpoint.id, closedAt: Not(IsNull()) },
    });
    if (closed) {
      throw new Error(
        `${endpoint.fqdn} could be opened without a sign-in and was closed, so it stays closed until its temporary instance is tried again.`,
      );
    }
    await this.k8s.applyManifest(
      kubeconfig,
      buildPublishedPort(
        endpoint.k8sNamespace,
        endpoint.id,
        { 'flui-app-id': endpoint.applicationId },
        endpoint.k8sServicePort,
      ),
    );
  }

  /** Applications that have an IPv6 address too go around the fence: the network of K3s keeps its rules on IPv4 only then. */
  private async assertFenceHolds(kubeconfig: string): Promise<void> {
    const nodes = await this.k8s.listNodes(kubeconfig);
    const ranges = nodes.flatMap(({ spec }) => [
      ...(spec?.podCIDRs ?? []),
      spec?.podCIDR ?? '',
    ]);
    if (ranges.some((range) => range.includes(':'))) throw instanceOnIpv6();
  }

  /** Whether every server there says it keeps applications apart. */
  isIsolated(clusterId: string, kubeconfig: string): Promise<boolean> {
    return this.isolation.confirmedOn(clusterId, kubeconfig);
  }

  async closePublished(
    kubeconfig: string,
    endpoint: PublishedEndpoint,
  ): Promise<void> {
    if (!(await this.isInInstance(endpoint.applicationId))) return;
    await this.k8s.deleteResource(
      kubeconfig,
      'NetworkPolicy',
      publishedPolicyName(endpoint.id),
      endpoint.k8sNamespace,
    );
  }

  /**
   * A fence names every server of the installation, and servers come and go.
   * Once a minute the addresses on record are compared with the ones each
   * instance was last closed to, so a new server is out of reach before it has
   * finished joining. A cluster that does not answer is tried again next time.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async keepFencesCurrent(): Promise<void> {
    try {
      const standing = await this.instances.find({
        where: { state: Not(StackInstanceState.REMOVED) },
        select: { id: true, namespace: true, clusterId: true },
      });
      this.forgetAllBut(standing.map((i) => i.id));
      if (!standing.length) return;
      const { addresses, unknown } = await this.installation.read();
      for (const host of unknown) {
        this.logger.warn(
          `The server ${host} never had an address, so the temporary instances there are now are not kept away from it`,
        );
      }
      const servers = addresses.join(' ');
      const now = Date.now();
      const due = standing.filter(({ id }) => {
        const last = this.renewed.get(id);
        return last?.servers !== servers || now - last.at >= RENEW_AFTER_MS;
      });
      await Promise.all(
        [...new Set(due.map((i) => i.clusterId))].map((clusterId) =>
          this.renewOn(
            clusterId,
            due.filter((i) => i.clusterId === clusterId),
            addresses,
          ),
        ),
      );
    } catch (error) {
      this.logger.warn(
        `The fences of the temporary instances were not checked: ${messageOf(error)}`,
      );
    }
  }

  /** A cluster that is slow to answer holds back its own instances, and no other cluster's. */
  private async renewOn(
    clusterId: string,
    due: Array<Pick<StackInstanceEntity, 'id' | 'namespace'>>,
    addresses: string[],
  ): Promise<void> {
    if (this.renewing.has(clusterId)) return;
    this.renewing.add(clusterId);
    try {
      const kubeconfig = await this.kubeconfigOf(clusterId);
      for (const instance of due) {
        await this.renewOne(kubeconfig, clusterId, instance, addresses).catch(
          (error) =>
            this.logger.warn(
              `The fence of the temporary instance ${instance.namespace} is not up to date: ${messageOf(error)}`,
            ),
        );
      }
    } catch (error) {
      this.logger.warn(
        `The fences of the temporary instances on cluster ${clusterId} are not up to date: ${messageOf(error)}`,
      );
    } finally {
      this.renewing.delete(clusterId);
    }
  }

  private async renewOne(
    kubeconfig: string,
    clusterId: string,
    { id, namespace }: Pick<StackInstanceEntity, 'id' | 'namespace'>,
    addresses: string[],
  ): Promise<void> {
    const space = await this.k8s.getResource(
      kubeconfig,
      'Namespace',
      namespace,
    );
    const labels = space?.metadata?.labels ?? {};
    if (labels[INSTANCE_LABEL] === id && !space.metadata.deletionTimestamp) {
      await this.close(kubeconfig, clusterId, namespace, labels, addresses);
    }
    this.renewed.set(id, { servers: addresses.join(' '), at: Date.now() });
  }

  private forgetAllBut(ids: string[]): void {
    const standing = new Set(ids);
    for (const id of this.renewed.keys()) {
      if (!standing.has(id)) this.renewed.delete(id);
    }
  }

  private async close(
    kubeconfig: string,
    clusterId: string,
    namespace: string,
    labels: Record<string, string>,
    servers?: string[],
  ): Promise<void> {
    await this.k8s.applyManifest(kubeconfig, buildInstanceFence(namespace));
    await this.egress.applyByLabels(
      kubeconfig,
      clusterId,
      namespace,
      labels,
      servers,
    );
    const shared = await this.k8s.getResource(
      kubeconfig,
      'NetworkPolicy',
      INSTANCE_SHARED_NAME,
      namespace,
    );
    if (shared && !leavesOutDataJobs(shared)) {
      await this.k8s.mergePatchObject(kubeconfig, dataJobsLeftOut(namespace));
    }
    await this.k8s.applyManifest(kubeconfig, buildTokenlessAccount(namespace));
  }

  /** The one quota its space has, whoever asks: see what Flui adds to the ceiling there. */
  private async limit(
    kubeconfig: string,
    { namespace, ceiling }: StackInstanceEntity,
  ): Promise<void> {
    if (!ceiling) throw instanceSpaceNotReady();
    await this.k8s.applyManifest(
      kubeconfig,
      buildInstanceLimits(namespace, ceiling),
    );
  }

  private async wanted(instanceId: string): Promise<StackInstanceEntity> {
    const instance = await this.instances.findOne({
      where: { id: instanceId },
    });
    if (!instance) throw instanceNotFound();
    if (!isWanted(instance.state)) throw instanceLeaving();
    return instance;
  }

  /**
   * A removal asked for between reading the instance and making its space may
   * have looked for one already and found none, so a space made here in the
   * meantime is taken back. One that was there is left to the removal.
   */
  private async makeSpace(
    kubeconfig: string,
    { id, namespace, projectId }: StackInstanceEntity,
  ): Promise<void> {
    if (await this.k8s.getResource(kubeconfig, 'Namespace', namespace)) return;
    await this.k8s.ensureNamespaceExists(kubeconfig, namespace, {
      'flui.cloud/tier': 'user',
      [INSTANCE_LABEL]: id,
      ...(projectId ? { [PROJECT_LABEL]: projectId } : {}),
    });
    try {
      await this.wanted(id);
    } catch (error) {
      await this.k8s.deleteNamespace(kubeconfig, namespace);
      throw error;
    }
  }

  private async openShared(
    kubeconfig: string,
    { namespace, projectId }: StackInstanceEntity,
    shared: SharedDependencyAddress[],
  ): Promise<void> {
    if (!shared.length) {
      await this.k8s.deleteResource(
        kubeconfig,
        'NetworkPolicy',
        INSTANCE_SHARED_NAME,
        namespace,
      );
      return;
    }
    const targets: SharedTarget[] = [];
    for (const address of shared) {
      targets.push(await this.targetOf(kubeconfig, projectId, address));
    }
    await this.k8s.applyManifest(
      kubeconfig,
      buildSharedDependencies(namespace, targets),
    );
  }

  /** Read from the service, whose pods are not always the application's own. */
  private async targetOf(
    kubeconfig: string,
    projectId: string | null,
    { namespace, service, fromAnotherProject }: SharedDependencyAddress,
  ): Promise<SharedTarget> {
    if (!namespace.startsWith(PROJECT_NAMESPACE_PREFIX)) {
      throw instanceSharedRefusal(service);
    }
    const space = await this.k8s.getResource(
      kubeconfig,
      'Namespace',
      namespace,
    );
    const labels = space?.metadata?.labels ?? {};
    if (labels[SANDBOX_LABEL] === 'true') throw instanceSharedRefusal(service);
    if (
      !fromAnotherProject &&
      (!projectId || labels[PROJECT_LABEL] !== projectId)
    ) {
      throw instanceSharedElsewhere(service);
    }
    const found = await this.k8s.getResource(
      kubeconfig,
      'Service',
      service,
      namespace,
    );
    const podLabels = found?.spec?.selector;
    const ports = found?.spec?.ports ?? [];
    // A rule without ports opens every one of them.
    if (!Object.keys(podLabels ?? {}).length || !ports.length) {
      throw instanceSharedRefusal(service);
    }
    return {
      namespace,
      podLabels,
      ports: ports.map(
        (p: {
          port: number;
          targetPort?: number | string;
          protocol?: string;
        }) => ({
          protocol: p.protocol ?? 'TCP',
          port: p.targetPort ?? p.port,
        }),
      ),
    };
  }

  private async ownLabels(
    kubeconfig: string,
    namespace: string,
    instanceId: string,
  ): Promise<Record<string, string>> {
    const space = await this.k8s.getResource(
      kubeconfig,
      'Namespace',
      namespace,
    );
    const labels: Record<string, string> = space?.metadata?.labels ?? {};
    if (
      labels[INSTANCE_LABEL] !== instanceId ||
      space.metadata.deletionTimestamp
    ) {
      throw instanceSpaceNotReady();
    }
    return { ...labels };
  }

  private async isInInstance(applicationId: string | null): Promise<boolean> {
    // Asked with no id, the database answers about any application at all.
    if (!applicationId) return false;
    return this.applications.exists({
      where: { id: applicationId, stackInstanceId: Not(IsNull()) },
      withDeleted: true,
    });
  }

  private async isOpenToAnybody(applicationId: string): Promise<boolean> {
    const application = await this.applications.findOne({
      where: { id: applicationId },
      withDeleted: true,
      select: { id: true, stackInstanceId: true },
    });
    if (!application?.stackInstanceId) return false;
    return opensToAnybody(
      await this.instances.findOne({
        where: { id: application.stackInstanceId },
      }),
    );
  }

  private async kubeconfigOf(clusterId: string): Promise<string> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (!cluster?.kubeconfigEncrypted) throw instanceSpaceNotReady();
    return this.encryption.decrypt(cluster.kubeconfigEncrypted);
  }
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
