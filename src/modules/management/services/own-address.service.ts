import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { isPublicIpv4 } from '../../dns/utils/ingress-addresses.core';
import {
  CONTROL_CLUSTER_TYPES,
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { ProviderDefinition } from '../entities/provider-definition.entity';

const ADDRESS = '{address}';
const UNKNOWN = 'the public address of the server Flui runs on';

/** Where the calls of this installation to a provider come from. */
@Injectable()
export class OwnAddressService {
  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
  ) {}

  /** Flui can move between the servers of its cluster, so each one counts. */
  async read(): Promise<string[]> {
    const control = await this.clusters.findOne({
      where: {
        clusterType: In([...CONTROL_CLUSTER_TYPES]),
        status: Not(ClusterStatus.DELETED),
      },
      relations: { nodes: true },
      order: { createdAt: 'ASC' },
    });
    const nodes = control?.nodes?.map((node) => node.ipAddress) ?? [];
    return [...new Set([control?.masterIpAddress, ...nodes])].filter(
      (address): address is string => isPublicIpv4(address),
    );
  }

  /** The provider with the address written where its guide asks to type it. */
  async writtenIn(provider: ProviderDefinition): Promise<ProviderDefinition> {
    const asked = provider.credentialFields?.guide;
    if (!asked) return provider;
    const guide = await this.inGuide(asked);
    if (guide === asked) return provider;
    return {
      ...provider,
      credentialFields: { ...provider.credentialFields, guide },
    };
  }

  async inGuide<Guide extends object>(guide: Guide): Promise<Guide> {
    const text = JSON.stringify(guide);
    if (!text.includes(ADDRESS)) return guide;
    const address = (await this.read()).join(' and ') || UNKNOWN;
    return JSON.parse(text.replaceAll(ADDRESS, () => address)) as Guide;
  }
}
