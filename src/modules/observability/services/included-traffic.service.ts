import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClusterNodeEntity } from '../../infrastructure/clusters/entities/cluster-node.entity';
import { ProviderFactory } from '../../providers/core/factories/provider.factory';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

/**
 * What each server may send in a month at no extra cost, as its provider says.
 * It changes with the machine and the place, so it is asked rather than known.
 */
@Injectable()
export class IncludedTrafficService {
  private readonly known = new Map<
    string,
    { bytes: number | null; until: number }
  >();

  constructor(
    private readonly moduleRef: ModuleRef,
    @InjectRepository(ClusterNodeEntity)
    private readonly nodes: Repository<ClusterNodeEntity>,
  ) {}

  /** By cluster and server name; null where the provider meters nothing or does not say. */
  async byServer(): Promise<Map<string, number | null>> {
    const nodes = await this.nodes.find({
      select: {
        id: true,
        clusterId: true,
        serverName: true,
        provider: true,
        providerResourceId: true,
      },
    });
    const found = await Promise.all(
      nodes.map(
        async (node) =>
          [
            `${node.clusterId}|${node.serverName}`,
            await this.of(node.provider, node.providerResourceId),
          ] as const,
      ),
    );
    return new Map(found);
  }

  private async of(provider: string, server: string): Promise<number | null> {
    if (!server) return null;
    const key = `${provider}|${server}`;
    const known = this.known.get(key);
    if (known && known.until > Date.now()) return known.bytes;
    try {
      const factory = this.moduleRef.get(ProviderFactory, { strict: false });
      const cloud = factory.getProvider(provider as CloudProvider);
      const bytes = (await cloud.includedTrafficBytes?.(server)) ?? null;
      this.known.set(key, { bytes, until: Date.now() + DAY });
      return bytes;
    } catch {
      const bytes = known?.bytes ?? null;
      this.known.set(key, { bytes, until: Date.now() + HOUR });
      return bytes;
    }
  }
}
