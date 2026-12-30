import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Not, Repository } from 'typeorm';
import { withAdvisoryLockWaiting } from '../../../common/leadership/advisory-lock';
import { VNetTopology } from '../../../management/entities/provider-capabilities.entity';
import { CapabilitiesProviderFactory } from '../../../providers/core/factories/capabilities-provider.factory';
import { ProviderFactory } from '../../../providers/core/factories/provider.factory';
import { networkZoneForRegion } from '../../../providers/core/network-zones';
import { CloudProvider } from '../../../providers/enums/cloud-provider.enum';
import { VNetEntity } from '../../vnets/entities/vnet.entity';
import { VNetsService } from '../../vnets/services/vnets.service';
import { ClusterEntity, ClusterStatus } from '../entities/cluster.entity';
import { freeNetworkRange, subnetRangeIn } from '../utils/network-range';

/** Marks a network a person never asked for, which goes away with its last cluster. */
const BUILT_FOR_CLUSTER = 'builtForCluster';

/** The private network of a cluster whose creator chose none, at the cluster's own provider. */
@Injectable()
export class ClusterOwnNetworkService {
  private readonly logger = new Logger(ClusterOwnNetworkService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(VNetEntity)
    private readonly networks: Repository<VNetEntity>,
    private readonly vnets: VNetsService,
    private readonly capabilities: CapabilitiesProviderFactory,
    private readonly providers: ProviderFactory,
    private readonly dataSource: DataSource,
  ) {}

  canBuild(provider: CloudProvider): boolean {
    return (
      !!this.topologyOf(provider) &&
      !!this.providers.getProvider(provider).createVNet
    );
  }

  async build(
    cluster: Pick<ClusterEntity, 'id' | 'name' | 'provider' | 'region'>,
  ): Promise<{ vnetId: string; subnetId: string; ipRange: string }> {
    const provider = cluster.provider as CloudProvider;
    const topology = this.topologyOf(provider);
    const zone = topology?.zones?.length
      ? (networkZoneForRegion(topology, cluster.region) ?? undefined)
      : cluster.region;
    // One at a time: two clusters created together would pick the same range.
    const { built, ipRange } = await withAdvisoryLockWaiting(
      this.dataSource,
      'cluster-own-network',
      async () => {
        const ipRange = freeNetworkRange(
          await this.taken(provider, zone),
          topology?.vnetIpRange,
        );
        const built = await this.vnets.createVNet({
          name: `${cluster.name}-network`,
          provider,
          ipRange,
          networkZone: zone,
          subnets: [
            {
              networkZone: zone ?? cluster.region,
              ipRange: topology?.supportsSubnets
                ? subnetRangeIn(ipRange, topology.subnetIpRange)
                : ipRange,
            },
          ],
          metadata: { clusterId: cluster.id, [BUILT_FOR_CLUSTER]: true },
        });
        return { built, ipRange };
      },
    );
    const subnet = built.subnets.find((one) => !one.ipRange.includes(':'));
    if (!subnet) {
      await this.vnets.deleteVNet(built.id);
      throw new Error(`Network ${built.name} came without a range for servers`);
    }
    this.logger.log(`Built network ${built.name} (${ipRange}) for its cluster`);
    return { vnetId: built.id, subnetId: subnet.id, ipRange };
  }

  /** Names the network when it could not be removed. One that other clusters joined stays. */
  async remove(
    cluster: Pick<ClusterEntity, 'id' | 'metadata'>,
  ): Promise<string | null> {
    const id = (cluster.metadata as { vnetConfig?: { vnetId?: string } } | null)
      ?.vnetConfig?.vnetId;
    if (!id) return null;
    const network = await this.networks.findOne({ where: { id } });
    if (!network?.metadata?.[BUILT_FOR_CLUSTER]) return null;
    if (await this.usedByAnother(id, cluster.id)) return null;
    try {
      // Its servers are gone with the cluster, which nobody noted down here.
      for (const subnet of network.subnets ?? []) subnet.attachedServerIds = [];
      await this.networks.save(network);
      await this.vnets.deleteVNet(id);
      return null;
    } catch (error) {
      this.logger.error(
        `Network ${network.name} was not removed: ${(error as Error).message}`,
      );
      return network.name;
    }
  }

  private topologyOf(provider: CloudProvider): VNetTopology | null {
    const { vnetTopology, supportsFluiManagedVNet } = this.capabilities
      .getCapabilitiesService(provider)
      .getStaticCapabilities();
    return supportsFluiManagedVNet ? null : (vnetTopology ?? null);
  }

  /** Clusters reach each other over the Flui network, so no two may share a range wherever they are. */
  private async taken(
    provider: CloudProvider,
    zone?: string,
  ): Promise<string[]> {
    const [known, { cidrs }] = await Promise.all([
      this.networks.find(),
      this.vnets.getOccupiedSubnets(provider, zone),
    ]);
    return [...known.map((network) => network.ipRange), ...cidrs];
  }

  private async usedByAnother(id: string, clusterId: string): Promise<boolean> {
    const others = await this.clusters.find({
      where: { id: Not(clusterId), status: Not(ClusterStatus.DELETED) },
    });
    return others.some(
      ({ metadata }) =>
        (metadata as { vnetConfig?: { vnetId?: string } } | null)?.vnetConfig
          ?.vnetId === id,
    );
  }
}
