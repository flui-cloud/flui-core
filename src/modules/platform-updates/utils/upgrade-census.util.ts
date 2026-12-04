import {
  PlatformUpgradeMetadata,
  UpgradePhaseCluster,
} from '../interfaces/platform-upgrade.interface';
import { ClusterRef } from './upgrade-plan.util';

export const GONE_NOTE =
  'Deleted while the update ran; there is nothing left to update on it.';

const settled = (c: UpgradePhaseCluster) =>
  c.status === 'done' || c.status === 'skipped';

/** Every cluster an update's phases still have to reach. */
export function clustersToReach(metadata: PlatformUpgradeMetadata): string[] {
  return [
    ...new Set(
      metadata.phases.flatMap((p) =>
        (p.clusters ?? []).filter((c) => !settled(c)).map((c) => c.clusterId),
      ),
    ),
  ];
}

function withNewClusters(
  listed: UpgradePhaseCluster[],
  updatable: ClusterRef[],
): UpgradePhaseCluster[] {
  const known = new Set(listed.map((c) => c.clusterId));
  const out = [...listed];
  for (const c of updatable.filter((u) => !known.has(u.id))) {
    const entry: UpgradePhaseCluster = {
      clusterId: c.id,
      clusterName: c.name,
      clusterType: c.clusterType,
      status: 'pending',
    };
    const control = out.findIndex((x) => x.clusterType === 'control');
    if (c.clusterType === 'workload' && control >= 0) {
      out.splice(control, 0, entry);
    } else {
      out.push(entry);
    }
  }
  return out;
}

/**
 * What an update finds when it starts walking again: a cluster deleted since
 * it was planned is skipped, with the reason, instead of failing the phase; the
 * cert-manager phase, which runs on what each cluster runs rather than on an
 * approved plan, also takes in the clusters added since. Returns whether
 * anything changed.
 */
export function reconnoitre(
  metadata: PlatformUpgradeMetadata,
  gone: Set<string>,
  updatable: ClusterRef[],
): boolean {
  let changed = false;
  for (const phase of metadata.phases) {
    if (phase.status === 'done' || phase.status === 'skipped') continue;
    if (phase.key === 'certificates') {
      const before = phase.clusters?.length ?? -1;
      phase.clusters = withNewClusters(phase.clusters ?? [], updatable);
      changed ||= phase.clusters.length !== before;
    }
    for (const c of phase.clusters ?? []) {
      if (settled(c) || !gone.has(c.clusterId)) continue;
      c.status = 'skipped';
      c.note = GONE_NOTE;
      c.error = undefined;
      changed = true;
    }
  }
  return changed;
}
