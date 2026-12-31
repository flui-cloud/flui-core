/**
 * Whether a new server would reach the others: over the private network of the
 * cluster, or over the one all the servers of its provider already sit in.
 */
export function nodesCanJoin(
  cluster: { metadata?: unknown },
  capabilities: { ownAddresses?: boolean } | null | undefined,
): boolean {
  const network = (
    cluster.metadata as { vnetConfig?: { vnetId?: string } } | null | undefined
  )?.vnetConfig;
  return Boolean(network?.vnetId) || capabilities?.ownAddresses === true;
}
