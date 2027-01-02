import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
  isControlClusterType,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { knownDnsProviders } from '../../providers/core/known-dns-providers';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import { AcmeCertificateService } from '../../providers/services/acme-certificate.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import type { StackEntity } from '../entities/stack.entity';
import { InstanceSpaceService } from '../services/instance-space.service';
import {
  STACK_INSTANCE_CLUSTER_CODE,
  instanceNotIsolated,
  stackConflict,
} from '../stack-errors';

const refused = (why: string) =>
  stackConflict(STACK_INSTANCE_CLUSTER_CODE, why);

/** The cluster pull requests run on. Asked when it is chosen, and again before anything is put there. */
@Injectable()
export class PreviewPlaceService {
  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly spaces: InstanceSpaceService,
    private readonly encryption: EncryptionService,
    private readonly k8s: KubernetesService,
    private readonly acme: AcmeCertificateService,
  ) {}

  async assertReady(clusterId: string): Promise<ClusterEntity> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (cluster?.status !== ClusterStatus.READY) {
      throw refused(
        cluster
          ? `The cluster ${cluster.name} is not ready, so nothing new can be put on it.`
          : 'This cluster does not exist.',
      );
    }
    let isolated: boolean;
    try {
      isolated = await this.spaces.isIsolated(
        cluster.id,
        this.encryption.decrypt(cluster.kubeconfigEncrypted),
      );
    } catch {
      throw refused(
        `The cluster ${cluster.name} does not answer, so Flui cannot tell whether pull requests can run there. Try again once it does.`,
      );
    }
    if (!isolated) throw instanceNotIsolated();
    return cluster;
  }

  /** For code of another repository: never next to the stack, nor next to Flui. */
  async assertApart(
    stack: Pick<StackEntity, 'clusterId'>,
    clusterId: string,
  ): Promise<ClusterEntity> {
    if (clusterId === stack.clusterId) {
      throw refused(
        'The stack itself runs on this cluster. Pull requests of other repositories only run on another one.',
      );
    }
    const cluster = await this.assertReady(clusterId);
    if (isControlClusterType(cluster.clusterType)) {
      throw refused(
        `Flui itself runs on the cluster ${cluster.name}. Pull requests of other repositories only run on another one.`,
      );
    }
    return cluster;
  }

  /** Providers whose key this cluster holds, to prove that its domains are its own. */
  async keysOn({ kubeconfigEncrypted }: ClusterEntity): Promise<DnsProvider[]> {
    const kubeconfig = this.encryption.decrypt(kubeconfigEncrypted);
    const held: DnsProvider[] = [];
    for (const provider of knownDnsProviders()) {
      for (const { secretName } of this.acme.dns01WebhookConfigs(provider)) {
        if (
          await this.k8s.secretExists(kubeconfig, secretName, 'cert-manager')
        ) {
          held.push(provider);
          break;
        }
      }
    }
    return held;
  }
}
