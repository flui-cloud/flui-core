import { FindOptionsWhere, MoreThan, Not, Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../servers/entities/infrastructure-operations.entity';

type Operation = InfrastructureOperationEntity;

const HERE_EVERY_MS = 60_000;
/** Longer than a database that answers late takes, and than its owner may miss. */
const SILENT_MS = 10 * 60_000;
/** One that waits its turn has nobody to say that it is there. */
const QUEUED_MS = 3_600_000;

const atIt = (resourceId: string): FindOptionsWhere<Operation> => ({
  operationType: OperationType.REBUILD_CLUSTER,
  resourceId,
  status: OperationStatus.IN_PROGRESS,
  updatedAt: MoreThan(new Date(Date.now() - SILENT_MS)),
});

/** The rebuild of this cluster that still goes on, or waits to: a load alone may take hours. */
export const rebuildInFlight = (
  operations: Repository<Operation>,
  resourceId: string,
): Promise<Operation | null> =>
  operations.findOne({
    where: [
      atIt(resourceId),
      {
        operationType: OperationType.REBUILD_CLUSTER,
        resourceId,
        status: OperationStatus.PENDING,
        createdAt: MoreThan(new Date(Date.now() - QUEUED_MS)),
      },
    ],
  });

/** Another one that is at it while this one gets its turn. */
export const rebuildAlreadyAtIt = (
  operations: Repository<Operation>,
  resourceId: string,
  own: string,
): Promise<Operation | null> =>
  operations.findOne({ where: { ...atIt(resourceId), id: Not(own) } });

/** Says that one is still there for as long as it works, whatever it waits for. */
export async function whileSayingItIsThere<T>(
  operations: Repository<Operation>,
  id: string,
  work: () => Promise<T>,
): Promise<T> {
  const beat = setInterval(() => {
    operations.update({ id }, { updatedAt: new Date() }).catch(() => undefined);
  }, HERE_EVERY_MS);
  try {
    return await work();
  } finally {
    clearInterval(beat);
  }
}
