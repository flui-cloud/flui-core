import { In, Not, Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../servers/entities/infrastructure-operations.entity';

const IN_FLIGHT = [OperationStatus.PENDING, OperationStatus.IN_PROGRESS];

const FIRST_PAUSE_MINUTES = 5;
const LONGEST_PAUSE_MINUTES = 60;
/** Failures past this many no longer lengthen the pause, so no more are read. */
const COUNTED = 5;

export interface RemovalHold {
  at: Date;
  error: string | null;
  until: Date;
}

/**
 * How long a failed removal waits before it is tried again: five minutes,
 * doubled by every failure in a row, up to an hour. Always tried again, unlike
 * a purchase, because the node left behind is one somebody keeps paying for.
 */
export function pauseMinutes(failuresInARow: number): number {
  return Math.min(
    FIRST_PAUSE_MINUTES * 2 ** Math.max(0, failuresInARow - 1),
    LONGEST_PAUSE_MINUTES,
  );
}

export async function removalHold(
  operations: Repository<InfrastructureOperationEntity>,
  clusterId: string,
  retryAskedAt: Date | null | undefined,
  now: Date = new Date(),
): Promise<RemovalHold | null> {
  const recent = await operations.find({
    where: {
      resourceId: clusterId,
      operationType: OperationType.REMOVE_WORKER,
      status: Not(In(IN_FLIGHT)),
    },
    order: { createdAt: 'DESC' },
    take: COUNTED,
  });
  const firstOther = recent.findIndex(
    (row) => row.status !== OperationStatus.FAILED,
  );
  const failures = firstOther === -1 ? recent : recent.slice(0, firstOther);
  if (!failures.length) return null;

  const failedAt = new Date(failures[0].updatedAt ?? failures[0].createdAt);
  if (retryAskedAt && new Date(retryAskedAt) >= failedAt) return null;
  const until = new Date(
    failedAt.getTime() + pauseMinutes(failures.length) * 60_000,
  );
  if (now >= until) return null;
  return { at: failedAt, error: failures[0].errorMessage ?? null, until };
}
