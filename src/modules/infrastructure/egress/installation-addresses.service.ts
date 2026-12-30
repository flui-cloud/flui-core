import { lookup } from 'node:dns/promises';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { In, IsNull, Not, Repository } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
} from '../clusters/entities/cluster.entity';
import { ServerNameEntity } from './entities/server-name.entity';
import { VNetSubnetEntity } from '../vnets/entities/vnet-subnet.entity';
import { recordedAddresses } from './installation-addresses';
import {
  declaredNodeNetworks,
  isUsablePrivateCidr,
} from '../../providers/core/host/cluster-private-networks';
import { isRange } from './listed-addresses.core';

export interface InstallationAddresses {
  addresses: string[];
  /** Servers recorded by a name nobody ever got an address for. */
  unknown: string[];
}

interface RecordedNetwork {
  vnetConfig?: { vnetId?: string; subnetId?: string };
}

/** Where the servers of every cluster of this installation answer. */
@Injectable()
export class InstallationAddressesService {
  private readonly logger = new Logger(InstallationAddressesService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ServerNameEntity)
    private readonly names: Repository<ServerNameEntity>,
    @InjectRepository(VNetSubnetEntity)
    private readonly subnets: Repository<VNetSubnetEntity>,
  ) {}

  /**
   * The private network of each cluster, as far as Flui has it on record:
   * where it made the network, or where somebody wrote it down. What else a
   * provider or an owner of servers has there is not known.
   */
  async networks(): Promise<string[]> {
    const clusters = await this.clusters.find({
      where: { deletedAt: IsNull(), status: Not(ClusterStatus.DELETED) },
      select: { id: true, metadata: true },
    });
    const recorded = clusters.map(
      ({ metadata }) => (metadata ?? {}) as RecordedNetwork,
    );
    const built = recorded.flatMap(({ vnetConfig }) => vnetConfig ?? []);
    const ids = built.flatMap(({ subnetId }) =>
      isUUID(subnetId) ? subnetId : [],
    );
    const whole = built.flatMap(({ vnetId, subnetId }) =>
      isUUID(vnetId) && !subnetId ? vnetId : [],
    );
    const subnets =
      ids.length + whole.length
        ? await this.subnets.find({
            where: [{ id: In(ids) }, { vnetId: In(whole) }],
            select: { id: true, ipRange: true },
          })
        : [];
    return [
      ...new Set([
        ...subnets.map(({ ipRange }) => ipRange),
        ...clusters.flatMap(declaredNodeNetworks),
      ]),
    ].filter((range) => isRange(range) && isUsablePrivateCidr(range));
  }

  async read(): Promise<InstallationAddresses> {
    const clusters = await this.clusters.find({
      where: { deletedAt: IsNull(), status: Not(ClusterStatus.DELETED) },
      select: {
        id: true,
        masterIpAddress: true,
        masterPrivateIp: true,
        metadata: true,
        nodes: { id: true, ipAddress: true, privateIp: true, metadata: true },
      },
      relations: { nodes: true },
    });
    const unknown: string[] = [];
    const addresses = await recordedAddresses(clusters, async (host) => {
      const found = await this.addressesOf(host);
      if (!found.length) unknown.push(host);
      return found;
    });
    return { addresses, unknown };
  }

  /** A name that does not resolve now keeps the addresses it last had. */
  private async addressesOf(host: string): Promise<string[]> {
    const known =
      (await this.names.findOne({ where: { host } }))?.addresses ?? [];
    let current: string[];
    try {
      const answers = await lookup(host, { all: true, family: 4 });
      current = [...new Set(answers.map((a) => a.address))].sort((a, b) =>
        a.localeCompare(b),
      );
    } catch (error) {
      this.logger.warn(
        `The server ${host} does not resolve (${error instanceof Error ? error.message : String(error)}); ${known.length ? 'its last address is used' : 'it has no address on record'}`,
      );
      return known;
    }
    if (!current.length) return known;
    if (current.join() !== known.join()) {
      await this.names.upsert({ host, addresses: current }, ['host']);
    }
    return current;
  }
}
