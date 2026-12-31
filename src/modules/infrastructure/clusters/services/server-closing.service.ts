import { Injectable, Logger } from '@nestjs/common';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import type { ICloudProvider } from '../../../providers/interfaces/cloud-provider.interface';
import { KubernetesService } from '../../shared/services/kubernetes.service';
import type { ClusterEntity } from '../entities/cluster.entity';
import type { ClusterNodeEntity } from '../entities/cluster-node.entity';
import {
  CLOSES_WITHIN_MS,
  answers,
  closingJob,
  waitUntilClosed,
} from '../utils/server-closing.core';

const JOB_NAMESPACE = 'flui-local-storage';

/**
 * Turns a server off. Where the provider only knows how to cut the power, the
 * operating system is asked to close first, or a database is left to repair
 * itself and a file written moments before is lost.
 */
@Injectable()
export class ServerClosingService {
  private readonly logger = new Logger(ServerClosingService.name);

  constructor(
    private readonly kubernetes: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  async powerOff(
    provider: ICloudProvider,
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
  ): Promise<void> {
    if (provider.stopCutsPower) {
      await this.close(cluster, node).catch((error: Error) =>
        this.logger.warn(
          `${node.serverName} could not be asked to close: ${error.message}`,
        ),
      );
    }
    await provider.powerOffServer!(node.providerResourceId);
  }

  protected isThere(host: string): Promise<boolean> {
    return answers(host);
  }

  protected wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async close(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
  ): Promise<void> {
    if (!cluster.kubeconfigEncrypted) return;
    const look = async () =>
      !!node.ipAddress && (await this.isThere(node.ipAddress));
    const heard = await look();
    await this.kubernetes.applyManifest(
      this.encryption.decrypt(cluster.kubeconfigEncrypted),
      closingJob(
        `flui-close-${Date.now()}`,
        JOB_NAMESPACE,
        node.serverName,
        new Date(Date.now() + CLOSES_WITHIN_MS),
      ),
    );
    const how = await waitUntilClosed(heard, look, (ms) => this.wait(ms));
    this.logger.log(`${node.serverName} asked to close: ${how}`);
  }
}
