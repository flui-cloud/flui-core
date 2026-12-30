import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CapabilitiesProviderFactory } from '../../../providers/core/factories/capabilities-provider.factory';
import { CloudProvider } from '../../../providers/enums/cloud-provider.enum';
import { ClusterEntity } from '../../clusters/entities/cluster.entity';
import { VNetEntity } from '../../vnets/entities/vnet.entity';

type Placed = Pick<ClusterEntity, 'provider' | 'metadata'>;

/** What the firewall of a cluster has to know about its private network. */
@Injectable()
export class FirewallNetworkService {
  constructor(
    @InjectRepository(VNetEntity)
    private readonly networks: Repository<VNetEntity>,
    private readonly capabilities: CapabilitiesProviderFactory,
  ) {}

  /** The network the firewall is made in, where the provider asks for one. */
  async networkIdFor(cluster: Placed): Promise<string | undefined> {
    if (!this.rulesOf(cluster)?.belongsToNetwork) return undefined;
    const network = await this.networkOf(cluster);
    if (!network) {
      throw new Error(
        'This provider keeps a firewall inside a private network, and the cluster has none',
      );
    }
    return network.providerResourceId;
  }

  /** The range to let in, where the firewall also filters the private network. */
  async rangeToOpen(cluster: Placed): Promise<string | null> {
    if (!this.rulesOf(cluster)?.coversPrivateTraffic) return null;
    return (await this.networkOf(cluster))?.ipRange ?? null;
  }

  private rulesOf({ provider }: Placed) {
    const known = provider as CloudProvider;
    return this.capabilities.isProviderSupported(known)
      ? this.capabilities.getCapabilitiesService(known).getStaticCapabilities()
          .firewall
      : undefined;
  }

  private async networkOf({ metadata }: Placed): Promise<VNetEntity | null> {
    const id = (metadata as { vnetConfig?: { vnetId?: string } } | null)
      ?.vnetConfig?.vnetId;
    return id ? this.networks.findOne({ where: { id } }) : null;
  }
}
