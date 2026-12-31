import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import {
  RecordedNode,
  clusterIngressValues,
  isPublicIpv4,
} from '../../dns/utils/ingress-addresses.core';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { MAX_PLACES, Place } from '../utils/live-measure.core';

export const CLUSTERS_SCOPE = 'clusters';
/** The others may not answer, and would take their time not to. */
export const RUNNING_STATUSES = [ClusterStatus.READY, ClusterStatus.SCALING];
const WEB_PORT = 443;
/** Every server of a cluster answers the others here. */
const NODE_PORT = 10250;

export interface MeasuredPlace extends Place {
  /** How the measuring program is started there. */
  kubeconfig: string;
  /** The servers of a cluster, for finding the one behind its address. */
  servers?: RecordedNode[];
}

export interface PlacesRead {
  places: MeasuredPlace[];
  /** How many there are beyond the ones measured. */
  left: number;
}

@Injectable()
export class NetworkPlacesService {
  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly kubernetes: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  read(scope: string): Promise<PlacesRead> {
    return scope === CLUSTERS_SCOPE ? this.ofClusters() : this.ofServers(scope);
  }

  /** Clusters meet on the public web port, the way one application calls another. */
  private async ofClusters(): Promise<PlacesRead> {
    const clusters = await this.clusters.find({
      where: { deletedAt: IsNull(), kubeconfigEncrypted: Not(IsNull()) },
      relations: ['nodes'],
      order: { createdAt: 'ASC' },
    });
    const places = clusters.map((cluster) => {
      const running = RUNNING_STATUSES.includes(cluster.status);
      const address = clusterIngressValues(cluster).find(isPublicIpv4);
      return {
        id: cluster.id,
        name: cluster.name,
        provider: cluster.provider,
        region: cluster.region,
        running,
        address: running && address ? address : null,
        port: WEB_PORT,
        node: null,
        kubeconfig: this.encryption.decrypt(cluster.kubeconfigEncrypted!),
        servers: cluster.nodes ?? [],
      };
    });
    const { places: some, left } = firstOf([
      ...places.filter((place) => place.running),
      ...places.filter((place) => !place.running),
    ]);
    return { places: reachingOutFirst(some), left };
  }

  private async ofServers(clusterId: string): Promise<PlacesRead> {
    const cluster = await this.clusters.findOne({
      where: { id: clusterId, deletedAt: IsNull() },
    });
    if (!cluster?.kubeconfigEncrypted) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }
    if (!RUNNING_STATUSES.includes(cluster.status)) {
      return { places: [], left: 0 };
    }
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    const nodes = await this.kubernetes.listNodes(kubeconfig);
    const servers = nodes
      .filter((node) => isReady(node.status?.conditions) && node.metadata?.name)
      .map((node) => ({
        id: node.metadata!.name!,
        name: node.metadata!.name!,
        provider: cluster.provider,
        region:
          node.metadata?.labels?.['topology.kubernetes.io/zone'] ??
          cluster.region,
        running: true,
        address:
          node.status?.addresses?.find((a) => a.type === 'InternalIP')
            ?.address ?? null,
        port: NODE_PORT,
        node: node.metadata!.name!,
        kubeconfig,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return firstOf(servers);
  }
}

/**
 * A place measures the ones after it, so those nobody reaches from outside go
 * first: they can still reach the others.
 */
function reachingOutFirst(places: MeasuredPlace[]): MeasuredPlace[] {
  const outward = places.filter((place) => place.running && !place.address);
  return [...outward, ...places.filter((place) => !outward.includes(place))];
}

function firstOf(all: MeasuredPlace[]): PlacesRead {
  const places = all.slice(0, MAX_PLACES);
  return { places, left: all.length - places.length };
}

function isReady(
  conditions: { type: string; status: string }[] | undefined,
): boolean {
  return !!conditions?.some((c) => c.type === 'Ready' && c.status === 'True');
}
