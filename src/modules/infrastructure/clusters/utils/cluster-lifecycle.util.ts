import { ClusterEntity, ClusterStatus } from '../entities/cluster.entity';

export const DESTROYED_STATUSES = [
  ClusterStatus.DELETING,
  ClusterStatus.DELETION_FAILED,
  ClusterStatus.DELETED,
];

/** A cluster someone asked to destroy: nothing should try to reach it any more. */
export function beingDestroyed(
  cluster: Pick<ClusterEntity, 'status' | 'deletedAt'>,
): boolean {
  return !!cluster.deletedAt || DESTROYED_STATUSES.includes(cluster.status);
}

/**
 * Nothing on this cluster can be removed any more, and nothing is left to
 * remove: it is not registered, was destroyed or is being destroyed, or was
 * declared lost. A stopped or silent cluster is not in this state, nor is one
 * whose own removal failed: what ran there may still run.
 */
export function beyondReach(
  cluster: Pick<ClusterEntity, 'status' | 'deletedAt'> | null | undefined,
): boolean {
  return (
    !cluster ||
    !!cluster.deletedAt ||
    [
      ClusterStatus.DELETING,
      ClusterStatus.DELETED,
      ClusterStatus.LOST,
    ].includes(cluster.status)
  );
}

/** Beyond reach and past its own deletion: one still being deleted is not gone yet. */
export function isGone(
  cluster: Pick<ClusterEntity, 'status' | 'deletedAt'>,
): boolean {
  return (
    beyondReach(cluster) &&
    (!!cluster.deletedAt || cluster.status !== ClusterStatus.DELETING)
  );
}
