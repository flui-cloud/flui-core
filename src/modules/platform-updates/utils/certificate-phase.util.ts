import {
  UpgradePlanCluster,
  UpgradePlanPhase,
} from '../interfaces/platform-upgrade.interface';
import { CertificateStackPlan, describeChange } from './certificate-stack.util';
import { PHASE_TITLE } from './platform-upgrade.util';
import { ClusterRef } from './upgrade-plan.util';

function base(cluster: ClusterRef) {
  return {
    clusterId: cluster.id,
    clusterName: cluster.name,
    clusterType: cluster.clusterType,
  };
}

export function certificateClusterFor(
  cluster: ClusterRef,
  plan: CertificateStackPlan,
): UpgradePlanCluster {
  return {
    ...base(cluster),
    changes: plan.changes.map(describeChange),
    upToDate: plan.changes.length === 0,
    blockers: [],
  };
}

export function unreadableCertificateCluster(
  cluster: ClusterRef,
  message: string,
): UpgradePlanCluster {
  return {
    ...base(cluster),
    upToDate: false,
    blockers: [`cert-manager on ${cluster.name} could not be read: ${message}`],
  };
}

export const NO_CERTIFICATES_PHASE: UpgradePlanPhase = {
  key: 'certificates',
  title: PHASE_TITLE.certificates,
  willRun: false,
  summary:
    'The bootstrap of this release does not bring cert-manager forward on existing clusters.',
  blockers: [],
  clusters: [],
};

function clusterMoves(c: UpgradePlanCluster): string {
  return `${c.clusterName}: ${(c.changes ?? []).join(', ')}`;
}

/** Workload clusters first, the control last, in the order given. */
export function certificatesPhaseFor(
  clusters: UpgradePlanCluster[],
): UpgradePlanPhase {
  const moving = clusters.filter((c) => !c.upToDate && !c.blockers.length);
  return {
    key: 'certificates',
    title: PHASE_TITLE.certificates,
    willRun: moving.length > 0,
    summary:
      moving.length === 0
        ? 'Every cluster already runs the cert-manager and DNS webhooks of this release.'
        : `${moving.map(clusterMoves).join('; ')}. Workload clusters first, the control last.`,
    blockers: clusters.flatMap((c) =>
      c.blockers.map((message) => ({
        phase: 'certificates' as const,
        message,
      })),
    ),
    clusters,
  };
}
