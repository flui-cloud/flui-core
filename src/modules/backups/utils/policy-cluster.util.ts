import { ClusterStatus } from '../../infrastructure/clusters/entities/cluster.entity';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { BackupPolicyStatus } from '../enums/backup-policy-status.enum';
import type { BackupPolicyEntity } from '../entities/backup-policy.entity';
import { nextDue } from './backup-cron.util';

/** Neither protected nor unprotected: a deleted or lost cluster. */
export const GONE_CLUSTER_STATUSES = [
  ClusterStatus.DELETED,
  ClusterStatus.LOST,
];

export type PolicyClusterVerdict = 'run' | 'retire' | 'skip';

/**
 * What a due policy does about its cluster. A deleted (or vanished) cluster
 * will never come back, so its policy retires. A lost one may be rebuilt under
 * the same id, so the run is only skipped and the policy stays active, which
 * reads as missed: a lost cluster that is not being backed up is worth an alarm.
 */
export function policyClusterVerdict(
  cluster: { status: ClusterStatus; deletedAt?: Date | null } | null,
): PolicyClusterVerdict {
  if (!cluster) return 'retire';
  if (cluster.status === ClusterStatus.DELETED || cluster.deletedAt) {
    return 'retire';
  }
  if (cluster.status === ClusterStatus.LOST) return 'skip';
  return 'run';
}

export const CLUSTER_GONE_REASON = 'cluster_gone';

/** A policy retired because its cluster no longer exists. */
export function retiredForGoneCluster(policy: {
  metadata?: Record<string, unknown> | null;
}): boolean {
  return policy.metadata?.pausedReason === CLUSTER_GONE_REASON;
}

/**
 * What a policy paused for a lost cluster becomes once it runs on a live one,
 * or null when nothing needs to change. Only the pause the loss caused is
 * lifted: one a person chose stays.
 */
export function resumedOnLiveCluster(
  policy: {
    metadata?: Record<string, unknown> | null;
    cronSchedule?: string | null;
  },
  now: Date,
): {
  enabled: true;
  status: BackupPolicyStatus;
  metadata: BackupPolicyEntity['metadata'];
  nextRunAt: Date | null;
} | null {
  if (!retiredForGoneCluster(policy)) return null;
  const {
    pausedReason: _reason,
    pausedAt: _at,
    ...rest
  } = policy.metadata ?? {};
  return {
    enabled: true,
    status: BackupPolicyStatus.ACTIVE,
    metadata: rest,
    nextRunAt: nextDue(policy.cronSchedule, now),
  };
}

/**
 * The control cluster a platform policy should run against, when it is not the
 * one it names. A platform backup belongs to the installation: a restore
 * retires the old control cluster's row, and its policy follows the
 * installation onto the cluster that replaced it.
 */
export function platformPolicyHome(
  policy: { clusterId?: string | null; engineClass?: string | null },
  policyCluster: { status: ClusterStatus; deletedAt?: Date | null } | null,
  liveControlId: string | null,
): string | null {
  if (policy.engineClass !== BackupEngineClass.PLATFORM) return null;
  if (!liveControlId || policy.clusterId === liveControlId) return null;
  return policyClusterVerdict(policyCluster) === 'run' ? null : liveControlId;
}
