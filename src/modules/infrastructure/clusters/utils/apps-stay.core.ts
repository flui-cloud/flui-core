import type { V1Node } from '@kubernetes/client-node';

/** Says that Flui closed this server to new apps, and not a person. */
export const HELD_WHILE_STOPPED = 'flui.cloud/held-while-stopped';

/**
 * The servers to close to new apps before a cluster is turned off. The apps of
 * the first server to close would otherwise move to the ones that close last,
 * and stay there after the next start. The others are left open: a cluster
 * started at the provider's own console must still have where to run its apps.
 */
export function toHold(nodes: V1Node[], lastToClose: string[]): string[] {
  const last = nodes.filter((n) =>
    lastToClose.includes(n.metadata?.name ?? ''),
  );
  if (last.length === nodes.length) return [];
  return last
    .filter((n) => !n.spec?.unschedulable)
    .map((n) => n.metadata!.name!);
}

export function heldHere(nodes: V1Node[]): string[] {
  return nodes
    .filter((n) => n.metadata?.annotations?.[HELD_WHILE_STOPPED])
    .map((n) => n.metadata!.name!);
}
