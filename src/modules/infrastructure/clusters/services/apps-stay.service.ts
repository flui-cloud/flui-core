import { Injectable, Logger } from '@nestjs/common';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { KubernetesService } from '../../shared/services/kubernetes.service';
import type { ClusterEntity } from '../entities/cluster.entity';
import { NodeType } from '../entities/cluster-node.entity';
import { HELD_WHILE_STOPPED, heldHere, toHold } from '../utils/apps-stay.core';

/** Keeps the apps of a cluster on their servers while it is turned off and on. */
@Injectable()
export class AppsStayService {
  private readonly logger = new Logger(AppsStayService.name);

  constructor(
    private readonly kubernetes: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  async hold(cluster: ClusterEntity): Promise<void> {
    const last = cluster.nodes
      .filter((n) => n.nodeType === NodeType.MASTER)
      .map((n) => n.serverName);
    await this.mark(cluster, true, (nodes) => toHold(nodes, last));
  }

  async release(cluster: ClusterEntity): Promise<void> {
    await this.mark(cluster, false, heldHere);
  }

  private async mark(
    cluster: ClusterEntity,
    held: boolean,
    which: (
      nodes: Awaited<ReturnType<KubernetesService['listNodes']>>,
    ) => string[],
  ): Promise<void> {
    if (!cluster.kubeconfigEncrypted) return;
    try {
      const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
      const names = which(await this.kubernetes.listNodes(kubeconfig));
      for (const name of names) {
        await this.kubernetes.holdNode(
          kubeconfig,
          name,
          HELD_WHILE_STOPPED,
          held,
        );
      }
    } catch (error) {
      this.logger.warn(
        `${cluster.name}: ${held ? 'its apps may move while it stops' : 'its first server may still refuse new apps'}: ${(error as Error).message}`,
      );
    }
  }
}
