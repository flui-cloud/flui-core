import { isIP } from 'node:net';
import type { ClusterEntity } from '../clusters/entities/cluster.entity';

type RecordedCluster = Pick<
  ClusterEntity,
  'masterIpAddress' | 'masterPrivateIp' | 'metadata' | 'nodes'
>;

const byosHost = (metadata: unknown) =>
  (metadata as { byos?: { host?: string } } | null | undefined)?.byos?.host;

const ingressAddressesOf = (metadata: unknown) =>
  (
    metadata as
      | { ingressAddresses?: { addresses?: string[] } }
      | null
      | undefined
  )?.ingressAddresses?.addresses ?? [];

/**
 * The addresses the servers of these clusters answer on, sorted. A server of
 * one's own can be recorded by name, which `resolve` turns into addresses.
 */
export async function recordedAddresses(
  clusters: RecordedCluster[],
  resolve: (host: string) => Promise<string[]>,
): Promise<string[]> {
  const recorded = new Set(
    clusters
      .flatMap((cluster) => [
        cluster.masterIpAddress,
        cluster.masterPrivateIp,
        byosHost(cluster.metadata),
        ...ingressAddressesOf(cluster.metadata),
        ...(cluster.nodes ?? []).flatMap((node) => [
          node.ipAddress,
          node.privateIp,
          byosHost(node.metadata),
        ]),
      ])
      .map((address) => address?.trim())
      .filter((address): address is string => !!address),
  );
  const names = [...recorded].filter((address) => !isIP(address));
  const resolved = await Promise.all(names.map((name) => resolve(name)));
  return [
    ...new Set([
      ...[...recorded].filter((address) => isIP(address)),
      ...resolved.flat(),
    ]),
  ].sort((a, b) => a.localeCompare(b));
}
