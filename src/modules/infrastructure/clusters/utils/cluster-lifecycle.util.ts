import { Logger } from '@nestjs/common';
import type { Repository } from 'typeorm';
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

export class CreationCancelled extends Error {}

const logger = new Logger('ClusterLifecycle');

/**
 * Waits for all of it even when one part failed, so whoever tries again does
 * not start beside what is still running.
 */
export async function endTogether<T>(work: Promise<T>[]): Promise<T[]> {
  const ended = await Promise.allSettled(work);
  const errors = ended.flatMap((one) =>
    one.status === 'rejected' ? [one.reason] : [],
  );
  if (errors.length) {
    const told =
      errors.find((e) => e instanceof CreationCancelled) ?? errors[0];
    for (const error of errors) {
      if (error !== told) {
        logger.warn(error instanceof Error ? error.message : String(error));
      }
    }
    throw told;
  }
  return Promise.all(work);
}

/** Called between two steps of a long piece of work; throws when it has to stop. */
export type StopCheck = () => Promise<void>;

export const keepGoing: StopCheck = async () => undefined;

/** Throws when the cluster is gone or going, so what builds it stops. */
export async function stopIfDestroyed(
  clusters: Pick<Repository<ClusterEntity>, 'findOne'>,
  clusterId: string,
): Promise<void> {
  const fresh = await clusters.findOne({ where: { id: clusterId } });
  if (!fresh || beingDestroyed(fresh)) {
    throw new CreationCancelled(
      'The cluster is being deleted, so its creation stopped',
    );
  }
}
