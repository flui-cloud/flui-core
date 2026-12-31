import { Injectable, Logger } from '@nestjs/common';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { withTimeout } from '../../shared/utils/with-timeout.util';
import { KubernetesService } from '../../shared/services/kubernetes.service';
import type { ClusterEntity } from '../entities/cluster.entity';
import {
  ANSWER_WITHIN_MS,
  AWAKE_WITHIN_MS,
  LOOK_AGAIN_MS,
  closedWithItsServer,
  stillAsleep,
} from '../utils/cluster-awake.core';

/**
 * A server that is on is not yet a cluster that works. After a start this
 * waits for every server to report to the cluster again.
 */
@Injectable()
export class ClusterAwakeService {
  private readonly logger = new Logger(ClusterAwakeService.name);

  constructor(
    private readonly kubernetes: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  /** The names of the servers that did not come back in time. */
  async waitFor(
    cluster: ClusterEntity,
    startedAt: Map<string, number>,
  ): Promise<string[]> {
    if (!cluster.kubeconfigEncrypted || startedAt.size === 0) return [];
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    let asleep = [...startedAt.keys()];
    const until = Date.now() + AWAKE_WITHIN_MS;
    for (;;) {
      try {
        const nodes = await withTimeout(
          this.kubernetes.listNodes(kubeconfig).catch((error: Error) => error),
          ANSWER_WITHIN_MS,
        );
        if (nodes instanceof Error) throw nodes;
        if (!nodes) throw new Error(`no answer in ${ANSWER_WITHIN_MS}ms`);
        asleep = stillAsleep(nodes, startedAt);
      } catch (error) {
        this.logger.debug(
          `${cluster.name} does not answer yet: ${(error as Error).message}`,
        );
      }
      if (asleep.length === 0) {
        await this.clearClosedCopies(kubeconfig);
        return [];
      }
      if (Date.now() >= until) return asleep;
      await this.wait(LOOK_AGAIN_MS);
    }
  }

  protected wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async clearClosedCopies(kubeconfig: string): Promise<void> {
    try {
      const pods = await this.kubernetes.listPodsEverywhere(kubeconfig, '');
      for (const { metadata } of pods.filter(closedWithItsServer)) {
        await this.kubernetes.deletePodAsSeen(
          kubeconfig,
          metadata!.namespace!,
          metadata!,
        );
      }
    } catch (error) {
      this.logger.warn(
        `The copies closed with their servers are still listed: ${(error as Error).message}`,
      );
    }
  }
}
