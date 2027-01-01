import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { KubePortForwardService } from '../database-console/services/kube-port-forward.service';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../shared/encryption/services/encryption.service';

/** Calls an application of a cluster from here, whether or not it has a public address. */
@Injectable()
export class ClusterReach {
  constructor(
    private readonly tunnels: KubePortForwardService,
    private readonly encryption: EncryptionService,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly kubernetes: KubernetesService,
  ) {}

  async through<T>(
    app: Pick<ApplicationEntity, 'id' | 'clusterId' | 'k8sNamespace'>,
    port: number,
    work: (address: string) => Promise<T>,
  ): Promise<T> {
    const tunnel = await this.tunnels.open(
      await this.accessTo(app.clusterId),
      app.k8sNamespace,
      `flui-app-id=${app.id}`,
      port,
    );
    try {
      return await work(`http://127.0.0.1:${tunnel.localPort}`);
    } finally {
      await tunnel.dispose();
    }
  }

  /** The private addresses its name stands for inside the cluster. */
  async addressesOf(
    app: Pick<ApplicationEntity, 'slug' | 'clusterId' | 'k8sNamespace'>,
  ): Promise<string[]> {
    const service = await this.kubernetes.getResource(
      await this.accessTo(app.clusterId),
      'Service',
      `${app.slug}-svc`,
      app.k8sNamespace,
    );
    const spec = service?.spec ?? {};
    const addresses: string[] = spec.clusterIPs ?? [spec.clusterIP];
    return addresses.filter((address) => address && address !== 'None');
  }

  private async accessTo(clusterId: string): Promise<string> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (!cluster?.kubeconfigEncrypted) {
      throw new ConflictException('This cluster cannot be reached yet.');
    }
    return this.encryption.decrypt(cluster.kubeconfigEncrypted);
  }
}
