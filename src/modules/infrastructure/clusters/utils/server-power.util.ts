import type { Repository } from 'typeorm';
import { isPublicIpv4 } from '../../../dns/utils/ingress-addresses.core';
import type { ICloudProvider } from '../../../providers/interfaces/cloud-provider.interface';
import type { ClusterEntity } from '../entities/cluster.entity';
import { ClusterNodeEntity, NodeType } from '../entities/cluster-node.entity';

const OFF = new Set(['off', 'stopped', 'stopped in place', 'stopped_in_place']);

/** Providers have their own words for a server that is off. */
export function isOff(status: string | null | undefined): boolean {
  return OFF.has((status ?? '').toLowerCase());
}

export function isRunning(status: string | null | undefined): boolean {
  return ['running', 'ready'].includes((status ?? '').toLowerCase());
}

/**
 * Records the public address a server came back with: some providers give a
 * new one at every start. DNS follows from the recorded one. A server that
 * shows no public address keeps what is recorded.
 */
export async function rereadAddress(
  provider: Pick<ICloudProvider, 'getServerDetailsAsDto'>,
  cluster: ClusterEntity,
  node: ClusterNodeEntity,
  store: {
    clusters: Pick<Repository<ClusterEntity>, 'save'>;
    nodes: Pick<Repository<ClusterNodeEntity>, 'save'>;
  },
): Promise<{ from: string | null; to: string } | null> {
  const now = (await provider.getServerDetailsAsDto(node.providerResourceId))
    ?.public_ip;
  const from = node.ipAddress ?? null;
  if (!isPublicIpv4(now) || now === from) return null;
  node.ipAddress = now;
  await store.nodes.save(node);
  if (
    node.nodeType === NodeType.MASTER &&
    (!cluster.masterIpAddress || cluster.masterIpAddress === from)
  ) {
    cluster.masterIpAddress = now;
    await store.clusters.save(cluster);
  }
  return { from, to: now };
}
