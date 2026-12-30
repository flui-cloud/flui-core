import { ApplicationEntity } from '../../applications/entities/application.entity';
import { AppMigrationEntity } from '../entities/app-migration.entity';
import { VolumeTransferPlan } from '../services/app-volume-transfer.service';

export function volumePlan(
  mig: AppMigrationEntity,
): VolumeTransferPlan | undefined {
  const destinationId = mig.provisionOverrides?.volumeDestinationId;
  return destinationId
    ? {
        destinationId,
        dedicatedNodeName: mig.provisionOverrides?.dedicatedNodeName,
      }
    : undefined;
}

/**
 * The app moves to the destination; a full migration also hands it the
 * rewired database env in the same write, so no moment exists where the app
 * row names the source cluster with the destination's database. Returns the
 * fields to write: the row was read before a copy that can take hours, and
 * writing all of it back would undo what was changed since.
 */
export function bindToTarget(
  mig: AppMigrationEntity,
  app: ApplicationEntity,
): Pick<ApplicationEntity, 'clusterId'> &
  Partial<Pick<ApplicationEntity, 'dedicatedNodeName' | 'env'>> {
  const dedicatedNodeName = volumePlan(mig)?.dedicatedNodeName;
  const env = mig.fullMigrationId ? mig.provisionOverrides?.env : undefined;
  const moved = {
    clusterId: mig.targetClusterId,
    ...(dedicatedNodeName ? { dedicatedNodeName } : {}),
    ...(env ? { env } : {}),
  };
  Object.assign(app, moved);
  return moved;
}
