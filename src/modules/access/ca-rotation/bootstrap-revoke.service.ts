import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { PLAN_CRD } from '../../platform-updates/utils/k3s-plans.util';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { SSHKeyEntity } from '../entities/ssh-key.entity';
import { BOOTSTRAP_KEY_COMMENT, revokeManifest } from './bootstrap-revoke.core';

/**
 * Keeps the bootstrap keys off the nodes of every ready cluster. A node is
 * reached with the certificates Flui signs; the plain key a cluster was created
 * with would otherwise stay on it for good, unexpiring and untouched by a CA
 * rotation.
 */
@Injectable()
export class BootstrapRevokeService {
  private readonly logger = new Logger(BootstrapRevokeService.name);
  private running = false;

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(SSHKeyEntity)
    private readonly keys: Repository<SSHKeyEntity>,
    private readonly kube: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  @Cron(process.env.FLUI_BOOTSTRAP_REVOKE_CRON || '*/10 * * * *')
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const clusters = await this.clusters.find({
        where: { status: ClusterStatus.READY },
      });
      const keys = await this.bootstrapKeys();
      for (const cluster of clusters) {
        if (!cluster.kubeconfigEncrypted || cluster.provider === 'byos')
          continue;
        try {
          await this.reconcile(cluster, keys);
        } catch (error) {
          this.logger.warn(
            `Bootstrap keys not revoked on ${cluster.name}: ${(error as Error).message}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }

  async reconcile(cluster: ClusterEntity, keys: string[]): Promise<void> {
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
    await this.kube.applyManifest(kubeconfig, revokeManifest(keys));
  }

  /**
   * Every bootstrap key the installation made, not only the cluster's own: a
   * provider that hands each new server all the keys of a project puts other
   * clusters' bootstrap keys on it too.
   */
  private async bootstrapKeys(): Promise<string[]> {
    const rows = await this.keys
      .createQueryBuilder('key')
      .select(['key.id', 'key.publicKey'])
      .where(`key.tags->>'purpose' = 'bootstrap' OR key.name LIKE :named`, {
        named: `${BOOTSTRAP_KEY_COMMENT}%`,
      })
      .getMany();
    return rows.map((row) => row.publicKey);
  }
}
