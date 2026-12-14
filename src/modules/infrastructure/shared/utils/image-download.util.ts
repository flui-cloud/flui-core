import * as k8s from '@kubernetes/client-node';

const RETRYING = new Set(['ErrImagePull', 'ImagePullBackOff']);
const STARTING = new Set(['ContainerCreating', 'PodInitializing']);
const PULL_EVENTS = new Set(['Pulling', 'Pulled', 'Failed', 'BackOff']);

/**
 * Answers a registry gives every time, so waiting longer cannot help. A
 * dropped connection can make one lookup answer "not found" too, which is why
 * a single answer of another kind is enough to keep waiting.
 */
const NEVER_DOWNLOADS =
  /not found|manifest unknown|unauthorized|denied|invalid reference format/i;

export interface ImageDownloadWait {
  /** How much longer than the readiness timeout an image may take to arrive. */
  graceMs: number;
  /** Called each time the wait is extended, with the images still on their way. */
  onDownloading?: (images: string[]) => void | Promise<void>;
}

/**
 * The images a pod is still fetching: one downloading now, or one whose
 * download broke off and that the node will try again.
 */
export function imagesStillDownloading(
  pod: k8s.V1Pod,
  events: k8s.CoreV1Event[],
): string[] {
  if (pod.metadata?.deletionTimestamp) return [];
  const statuses = [
    ...(pod.status?.initContainerStatuses ?? []),
    ...(pod.status?.containerStatuses ?? []),
  ];
  const pulling = lastPullEvent(events)?.reason === 'Pulling';
  const failures = events
    .filter((e) => e.reason === 'Failed')
    .map((e) => e.message ?? '')
    .filter((m) => m.startsWith('Failed to pull image'));
  const retryable =
    failures.length === 0 || failures.some((m) => !NEVER_DOWNLOADS.test(m));

  return statuses
    .filter((s) => {
      const reason = s.state?.waiting?.reason ?? '';
      if (RETRYING.has(reason)) return retryable;
      return STARTING.has(reason) && pulling;
    })
    .map((s) => s.image);
}

function lastPullEvent(events: k8s.CoreV1Event[]): k8s.CoreV1Event | undefined {
  const at = (e: k8s.CoreV1Event) =>
    new Date(e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp ?? 0).getTime();
  return events
    .filter((e) => PULL_EVENTS.has(e.reason ?? ''))
    .sort((a, b) => at(b) - at(a))[0];
}
