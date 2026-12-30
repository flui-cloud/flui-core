import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { WorkloadNamespaceService } from '../../applications/services/workload-namespace.service';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { isGone } from '../../infrastructure/clusters/utils/cluster-lifecycle.util';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { PROJECT_LABEL } from '../../projects/project-spaces.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import {
  buildCloneFence,
  cloneFenceNames,
} from '../core/instance-space.manifest';

interface Place {
  /** The stack of the copy. */
  id: string;
  clusterId: string;
  namespace: string;
  projectId: string;
}

/**
 * Keeps the data of a permanent copy to the copy until it is ready. Its space
 * is that of a project, which nothing closes: once the data is ready this is
 * taken away, and the copy is reached and reaches out like the others there.
 */
@Injectable()
export class CloneFenceService {
  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly k8s: KubernetesService,
    private readonly spaces: WorkloadNamespaceService,
    private readonly encryption: EncryptionService,
  ) {}

  async close(
    { id, clusterId, namespace, projectId }: Place,
    parts: { all: string[]; stores: string[] },
  ): Promise<void> {
    const kubeconfig = this.kubeconfigIn(
      await this.clusters.findOne({ where: { id: clusterId } }),
    );
    // Nothing may have been released in the project yet. Its own rule is written
    // again too: rules add up, and an older one does not leave these jobs out.
    await this.spaces.ensure(
      kubeconfig,
      namespace,
      { 'flui.cloud/tier': 'user', [PROJECT_LABEL]: projectId },
      clusterId,
    );
    await this.k8s.applyManifest(
      kubeconfig,
      buildCloneFence(namespace, id, parts),
    );
  }

  async open({
    id,
    clusterId,
    namespace,
  }: Pick<Place, 'id' | 'clusterId' | 'namespace'>): Promise<void> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (cluster && isGone(cluster)) return;
    const kubeconfig = this.kubeconfigIn(cluster);
    for (const name of Object.values(cloneFenceNames(id))) {
      await this.k8s.deleteResource(
        kubeconfig,
        'NetworkPolicy',
        name,
        namespace,
      );
    }
  }

  private kubeconfigIn(cluster: ClusterEntity | null): string {
    if (!cluster?.kubeconfigEncrypted) {
      throw new Error('The cluster cannot be reached.');
    }
    return this.encryption.decrypt(cluster.kubeconfigEncrypted);
  }
}
