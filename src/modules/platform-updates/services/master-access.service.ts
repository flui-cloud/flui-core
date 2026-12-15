import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
  isControlClusterType,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { MasterKind } from './bootstrap-files.service';
import { MasterAccess } from '../interfaces/install-values.interface';
import { ClusterRef } from '../utils/upgrade-plan.util';
import {
  LIVE_CONTROL_ORDER,
  liveControlWhere,
} from '../../infrastructure/clusters/utils/live-control-cluster.util';

const GONE = new Set<ClusterStatus>([
  ClusterStatus.DELETING,
  ClusterStatus.DELETION_FAILED,
  ClusterStatus.DELETED,
  ClusterStatus.LOST,
]);

/** The kubeconfig and master node of a cluster, as the platform update reaches them. */
@Injectable()
export class MasterAccessService {
  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    private readonly encryptionService: EncryptionService,
  ) {}

  /** The ready clusters a platform update reaches, oldest first. */
  async updatableClusters(): Promise<ClusterRef[]> {
    const rows = await this.clusterRepository.find({
      where: { status: ClusterStatus.READY },
      order: { createdAt: 'ASC' },
    });
    return rows
      .filter((c) => c.kubeconfigEncrypted)
      .map((c) => ({
        id: c.id,
        name: c.name,
        clusterType: isControlClusterType(c.clusterType)
          ? ('control' as const)
          : ('workload' as const),
      }));
  }

  /** Of these clusters, the ones deleted, being deleted or lost since. */
  async goneClusterIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.clusterRepository.find({
      where: { id: In(ids) },
      select: ['id', 'status'],
    });
    const alive = new Set(
      rows.filter((r) => !GONE.has(r.status)).map((r) => r.id),
    );
    return new Set(ids.filter((id) => !alive.has(id)));
  }

  async controlMaster(): Promise<MasterAccess> {
    const cluster = await this.clusterRepository.findOne({
      where: liveControlWhere(),
      order: LIVE_CONTROL_ORDER,
      relations: ['nodes'],
    });
    if (!cluster?.kubeconfigEncrypted) {
      throw new BadRequestException(
        'No control cluster with a kubeconfig is recorded.',
      );
    }
    return this.accessTo(cluster, 'control');
  }

  /** The master of one cluster; without an id, the control cluster's. */
  async masterAccess(clusterId?: string): Promise<MasterAccess> {
    if (!clusterId) return this.controlMaster();
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
      relations: ['nodes'],
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found.`);
    }
    if (!cluster.kubeconfigEncrypted) {
      throw new BadRequestException(
        `Cluster ${cluster.name ?? clusterId} has no kubeconfig recorded.`,
      );
    }
    return this.accessTo(
      cluster,
      isControlClusterType(cluster.clusterType) ? 'control' : 'workload',
    );
  }

  private accessTo(cluster: ClusterEntity, kind: MasterKind): MasterAccess {
    const master = (cluster.nodes ?? []).find((n) => n.nodeType === 'master');
    if (!master?.serverName) {
      throw new BadRequestException(
        `The ${kind} cluster has no master node recorded.`,
      );
    }
    return {
      cluster,
      kubeconfig: this.encryptionService.decrypt(
        cluster.kubeconfigEncrypted as string,
      ),
      node: master.serverName,
      kind,
    };
  }
}
