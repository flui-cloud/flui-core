import { In, Not, Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../servers/entities/infrastructure-operations.entity';
import { serverNeverJoined } from '../../clusters/utils/node-install.util';

const IN_FLIGHT = [OperationStatus.PENDING, OperationStatus.IN_PROGRESS];

export type PurchaseHoldCause = 'sold-out' | 'did-not-join';

/** A failed purchase that still holds the group back. */
export interface PurchaseHold {
  failedAt: Date;
  error: string | null;
  /** Set when the hold ends by itself, with what caused it. */
  until?: Date;
  cause?: PurchaseHoldCause;
}

/** Minutes a provider's "none left" holds the group before availability decides again. */
export const SOLD_OUT_PAUSE_MINUTES = 10;

/**
 * Refusals a provider gives before any server exists because it has none of
 * that machine to sell right now. Nothing is left behind, so the condition is
 * temporary, not a fault for a person to look at. A module says so on the
 * operation; this reads it from the words of the providers without one.
 */
const SOLD_OUT = /\((resource_unavailable|placement_error)\)/;

/** Minutes a machine that never joined holds the group: enough to give it back. */
export const DID_NOT_JOIN_PAUSE_MINUTES = 10;

/** Machines in a row that never joined before a person has to look. */
export const JOINS_LOST_IN_A_ROW = 3;

export function didNotJoin(error: string | null | undefined): boolean {
  return !!error && serverNeverJoined(error);
}

export function soldOut(error: string | null | undefined): boolean {
  return !!error && SOLD_OUT.test(error);
}

/**
 * The purchase that holds a cluster's buying back, or null when none does.
 *
 * Only the latest finished purchase counts: one that went through after a
 * failure ends the hold on its own. A machine sold out between reading and
 * ordering holds only for a short pause, after which the next reading of
 * availability decides. A machine that never joined is given back by the group,
 * so it too holds for a pause, until several in a row say the cause is not the
 * machine. Any other failure holds until a person asks the group to try again.
 * The one reading shared by the loop that buys and every surface that shows the
 * group, so they cannot disagree.
 */
export async function purchaseHold(
  operations: Repository<InfrastructureOperationEntity>,
  clusterId: string,
  retryAskedAt: Date | null | undefined,
  now: Date = new Date(),
): Promise<PurchaseHold | null> {
  const last = await operations.findOne({
    where: {
      resourceId: clusterId,
      operationType: OperationType.ADD_WORKER,
      status: Not(In(IN_FLIGHT)),
    },
    order: { createdAt: 'DESC' },
  });
  if (last?.status !== OperationStatus.FAILED) return null;
  const failedAt = new Date(last.updatedAt ?? last.createdAt);
  if (retryAskedAt && new Date(retryAskedAt) >= failedAt) return null;
  const error = last.errorMessage ?? null;
  if (last.metadata?.soldOut === true || soldOut(error)) {
    const until = new Date(
      failedAt.getTime() + SOLD_OUT_PAUSE_MINUTES * 60_000,
    );
    if (now >= until) return null;
    return { failedAt, error, until, cause: 'sold-out' };
  }
  if (
    didNotJoin(error) &&
    !(await joinsKeepFailing(operations, clusterId, retryAskedAt))
  ) {
    const until = new Date(
      failedAt.getTime() + DID_NOT_JOIN_PAUSE_MINUTES * 60_000,
    );
    if (now >= until) return null;
    return { failedAt, error, until, cause: 'did-not-join' };
  }
  return { failedAt, error };
}

async function joinsKeepFailing(
  operations: Repository<InfrastructureOperationEntity>,
  clusterId: string,
  retryAskedAt: Date | null | undefined,
): Promise<boolean> {
  const recent = await operations.find({
    where: {
      resourceId: clusterId,
      operationType: OperationType.ADD_WORKER,
      status: Not(In(IN_FLIGHT)),
    },
    order: { createdAt: 'DESC' },
    take: JOINS_LOST_IN_A_ROW,
  });
  return (
    recent.length === JOINS_LOST_IN_A_ROW &&
    recent.every(
      (row) =>
        row.status === OperationStatus.FAILED &&
        didNotJoin(row.errorMessage) &&
        !(retryAskedAt && new Date(retryAskedAt) >= new Date(row.createdAt)),
    )
  );
}
