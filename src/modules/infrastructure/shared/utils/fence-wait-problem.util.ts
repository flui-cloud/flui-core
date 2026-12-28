import type * as k8s from '@kubernetes/client-node';

/** The first container of every pod of a temporary instance: see `applications/utils/fence-wait`. */
export const FENCE_WAIT_NAME = 'flui-wait-for-isolation';

/** Why a workload never started, when its pods still wait for the rules of their space; null otherwise. */
export function fenceWaitProblem(pods: k8s.V1Pod[]): string | null {
  const servers = pods
    .filter(
      (pod) =>
        !pod.metadata?.deletionTimestamp &&
        (pod.status?.initContainerStatuses ?? []).some(
          (s) => s.name === FENCE_WAIT_NAME && !!s.state?.running,
        ),
    )
    .map((pod) => pod.spec?.nodeName ?? '')
    .filter(Boolean);
  if (!servers.length) return null;
  const where = [...new Set(servers)].sort((a, b) => a.localeCompare(b));
  return `It was not started because the network rules of its temporary instance are not in force on ${where.join(', ')}. Flui starts nothing there without them. If this lasts, that server is not applying network rules: check that it is ready, then deploy again.`;
}
