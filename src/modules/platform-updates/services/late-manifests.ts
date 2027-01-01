import { Logger } from '@nestjs/common';
import { RETIRED_MANIFESTS } from '../utils/retired-manifests.util';
import { writableFiles } from '../utils/platform-upgrade.util';
import { ManifestRefreshService } from './manifest-refresh.service';
import { RolloutWait } from './manifest-rollout.guard';

/** Files an API older than this one leaves behind or refuses to replace. */
const LATE_FILES = [
  ...RETIRED_MANIFESTS,
  '01a-flui-local-storage.yaml',
  '05-vmsingle.yaml',
];

/**
 * The manifests phase runs on the API being replaced, which knows neither which
 * files this release retired nor that the metrics store may move to a volume.
 * The new API finishes both here. Every later update finds nothing to do, and a
 * failure leaves the files in place for the next one.
 */
export async function finishManifests(
  manifests: Pick<ManifestRefreshService, 'plan' | 'apply'>,
  ref: string,
  awaitRollout: RolloutWait,
  logger: Logger,
): Promise<void> {
  try {
    const options = { ref, only: LATE_FILES };
    const plan = await manifests.plan(options);
    const files = writableFiles(plan.entries);
    if (files.length === 0) return;
    await manifests.apply({ ...options, planId: plan.planId, awaitRollout });
    logger.log(
      `Finished the control manifests: ${files.map((f) => `${f.action} ${f.name}`).join(', ')}`,
    );
  } catch (error) {
    logger.warn(
      `Could not finish the control manifests, the next update tries again: ${(error as Error).message}`,
    );
  }
}
