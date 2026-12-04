import { K3sNodeView } from '../interfaces/k3s-upgrade.interface';

/**
 * The nodes an upgrade found open and leaves cordoned. The upgrade controller
 * reopens a node only when its job finishes, and the plans are removed once
 * every node reports the target version, so a node whose job had not finished
 * by then — the server whose restart took the API away is the usual one —
 * stays cordoned. A node cordoned before the upgrade is left as it was.
 */
export function nodesToReopen(
  openBefore: string[] | undefined,
  nodes: K3sNodeView[],
): string[] {
  if (!openBefore?.length) return [];
  const open = new Set(openBefore);
  return nodes
    .filter((n) => open.has(n.name) && n.schedulable === false)
    .map((n) => n.name);
}
