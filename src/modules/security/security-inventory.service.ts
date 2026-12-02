import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { buildInventory, InventoryItem, PodView } from './inventory.core';

export interface ClusterInventory {
  clusterId: string;
  clusterName: string;
  readAt: string;
  items: InventoryItem[];
}

/** What runs on a cluster, read from the cluster itself: the digests the nodes run, not the tags asked for. */
@Injectable()
export class SecurityInventoryService {
  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly kube: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  async forCluster(clusterId: string): Promise<ClusterInventory> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (!cluster?.kubeconfigEncrypted) {
      throw new NotFoundException(
        `Cluster ${clusterId} not found or not reachable.`,
      );
    }
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    const { coreApi } = this.kube.getKubeClient(kubeconfig);
    const [namespaces, pods] = await Promise.all([
      coreApi.listNamespace(),
      coreApi.listPodForAllNamespaces(),
    ]);
    const nsLabels = new Map(
      (namespaces.items ?? []).map((n) => [
        n.metadata?.name ?? '',
        n.metadata?.labels ?? {},
      ]),
    );
    const views: PodView[] = (pods.items ?? [])
      .filter(
        (p) => p.status?.phase === 'Running' || p.status?.phase === 'Pending',
      )
      .map((p) => {
        const statuses = new Map(
          [
            ...(p.status?.initContainerStatuses ?? []),
            ...(p.status?.containerStatuses ?? []),
          ].map((s) => [s.name, s.imageID || null]),
        );
        const owner = p.metadata?.ownerReferences?.[0];
        return {
          namespace: p.metadata?.namespace ?? '',
          name: p.metadata?.name ?? '',
          labels: p.metadata?.labels ?? {},
          namespaceLabels: nsLabels.get(p.metadata?.namespace ?? '') ?? {},
          owner: owner ? { kind: owner.kind, name: owner.name } : null,
          nodeName: p.spec?.nodeName ?? null,
          containers: [
            ...(p.spec?.initContainers ?? []),
            ...(p.spec?.containers ?? []),
          ].map((c) => ({
            name: c.name,
            image: c.image ?? '',
            imageID: statuses.get(c.name) ?? null,
          })),
        };
      });
    return {
      clusterId: cluster.id,
      clusterName: cluster.name,
      readAt: new Date().toISOString(),
      items: buildInventory(views),
    };
  }
}
