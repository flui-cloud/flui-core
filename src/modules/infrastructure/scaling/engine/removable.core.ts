import {
  ClusterNodeEntity,
  NodeStatus,
  NodeType,
} from '../../clusters/entities/cluster-node.entity';
import { isTemporaryNode } from '../../clusters/utils/temporary-node';
import { haRoleOf } from '../../clusters/utils/ha-node-role';

/** A node the fleet could give back, named so something can actually remove it. */
export interface RemovableNode {
  id: string;
  name: string;
  hourlyEur: number | null;
}

/**
 * Which nodes the fleet may give back, the first choice first.
 *
 * The one a standing order named, when it named one. Otherwise one bought for a
 * passing load, which holds no data and is there to go back; then the dearest
 * worker: coming back to the target is about the bill, and giving back the
 * cheapest machine of an oversized fleet is the version of this that costs
 * money to run. A group that spreads its nodes gives back from the region
 * holding the most of them first, so coming down keeps the fleet spread. Never
 * the master, never a node an operator added for high availability, and never
 * a node already leaving. The preview a person reads
 * before saving asks the same function, so the two never name different
 * machines.
 */
export function removableInOrder(
  rows: ClusterNodeEntity[],
  named: string | null,
  spread = false,
): RemovableNode[] {
  const workers = rows.filter(
    (row) =>
      row.nodeType !== NodeType.MASTER &&
      row.status !== NodeStatus.DELETING &&
      !haRoleOf(row),
  );

  const crowd = (row: ClusterNodeEntity) =>
    spread
      ? rows.filter(
          (other) =>
            other.status !== NodeStatus.DELETING && other.region === row.region,
        ).length
      : 0;
  const asked = workers.find(
    (row) => row.serverName === named || row.id === named,
  );
  const ordered = asked
    ? [asked]
    : [...workers].sort(
        (a, b) =>
          Number(isTemporaryNode(b)) - Number(isTemporaryNode(a)) ||
          crowd(b) - crowd(a) ||
          (b.hourlyPriceEur ?? -1) - (a.hourlyPriceEur ?? -1) ||
          a.serverName.localeCompare(b.serverName),
      );

  return ordered.map((row) => ({
    id: row.id,
    name: row.serverName,
    hourlyEur: row.hourlyPriceEur ?? null,
  }));
}

/**
 * The first of them that can be emptied. One that holds data does not keep the
 * fleet above its target while an empty one stands beside it. When none can,
 * the first choice is the one to explain; a cluster that does not answer about
 * one says nothing about the next.
 */
export async function firstToEmpty<T extends { ok: boolean }>(
  candidates: RemovableNode[],
  check: (candidate: RemovableNode) => Promise<T | null>,
): Promise<{ candidate: RemovableNode; drain: T | null } | null> {
  let refused: { candidate: RemovableNode; drain: T | null } | null = null;
  for (const candidate of candidates) {
    const drain = await check(candidate);
    if (!drain || drain.ok) return { candidate, drain };
    refused ??= { candidate, drain };
  }
  return refused;
}
