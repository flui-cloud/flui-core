import type * as k8s from '@kubernetes/client-node';
import type { CrashDiagnosisEntity } from '../entities/crash-diagnosis.entity';

export const STABLE_FOR_MS = 90_000;

/** Written about a public application and not about a copy of it: whoever gives it an address closes it. */
export const NO_ENDPOINT_PATTERN_KEY = 'no-public-endpoint';

type Open = Pick<
  CrashDiagnosisEntity,
  'containerName' | 'category' | 'patternMatchedKey'
>;

const OVER = new Set(['Succeeded', 'Failed']);

export function livePods(pods: readonly k8s.V1Pod[]): k8s.V1Pod[] {
  return pods.filter(
    (pod) =>
      !pod.metadata?.deletionTimestamp && !OVER.has(pod.status?.phase ?? ''),
  );
}

const conditionOf = (pod: k8s.V1Pod, type: string) =>
  pod.status?.conditions?.find((c) => c.type === type);

export const isReady = (pod: k8s.V1Pod): boolean =>
  conditionOf(pod, 'Ready')?.status === 'True';

function readyLongEnough(pod: k8s.V1Pod, now: number): boolean {
  if (!isReady(pod)) return false;
  const ready = conditionOf(pod, 'Ready');
  const since = new Date(ready?.lastTransitionTime ?? now).getTime();
  return now - since >= STABLE_FOR_MS;
}

const runs = (pod: k8s.V1Pod, container: string): boolean =>
  !!pod.spec?.containers?.some((c) => c.name === container);

/**
 * Whether what a diagnosis says is over, read from the copies as they are now.
 * One about a container is over when every copy that has it has been ready for
 * a while; one about a copy that found no place, when they all have one.
 */
export function recovered(
  diagnosis: Open,
  pods: readonly k8s.V1Pod[],
  now: number,
): boolean {
  if (diagnosis.patternMatchedKey === NO_ENDPOINT_PATTERN_KEY) return false;
  const live = livePods(pods);
  if (!live.length) return false;
  if (diagnosis.containerName === null) {
    return live.every((p) => conditionOf(p, 'PodScheduled')?.status === 'True');
  }
  const container = diagnosis.containerName;
  const own = live.filter((pod) => runs(pod, container));
  return (own.length ? own : live).every((pod) => readyLongEnough(pod, now));
}
