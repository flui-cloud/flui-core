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

/** A name that is not one is refused without asking any registry. */
const NOT_A_NAME = 'InvalidImageName';
const FAILING = new Set([...RETRYING, NOT_A_NAME]);
const MINUTE_MS = 60_000;
/** A lookup that drops can say "not found" once, so even that answer is waited out. */
const NEVER_MINUTES = 5;
const DROPPED_MINUTES = 15;

export interface MissingImage {
  image: string;
  reason: string;
}

interface Waiting {
  image?: string;
  state?: { waiting?: { reason?: string } };
}

/** The image that keeps a pod from starting, in whichever of its containers. */
export function imageNotArriving(pod: {
  status?: {
    initContainerStatuses?: Waiting[];
    containerStatuses?: Waiting[];
  };
}): MissingImage | undefined {
  const { initContainerStatuses = [], containerStatuses = [] } =
    pod.status ?? {};
  for (const { image, state } of [
    ...initContainerStatuses,
    ...containerStatuses,
  ]) {
    const reason = state?.waiting?.reason;
    if (FAILING.has(reason)) return { image, reason };
  }
  return undefined;
}

/**
 * Whether waiting longer for it is of no use. Counted from its own first
 * failure, so a slow download is never cut short; without events nobody knows
 * that, and the pod is left to its own deadline.
 */
export function willNotArrive(
  missing: MissingImage | undefined,
  events: k8s.CoreV1Event[],
  now: number,
): boolean {
  if (!missing) return false;
  if (missing.reason === NOT_A_NAME) return true;
  if (lastPullEvent(events)?.reason === 'Pulling') return false;
  const failures = events.filter(
    (e) =>
      e.reason === 'Failed' &&
      e.message?.startsWith(`Failed to pull image "${missing.image}"`),
  );
  if (!failures.length) return false;
  const since = Math.min(
    ...failures.map((e) =>
      new Date(
        e.firstTimestamp ?? e.eventTime ?? e.lastTimestamp ?? now,
      ).getTime(),
    ),
  );
  const isGone = failures.every((e) => NEVER_DOWNLOADS.test(e.message));
  return now - since > (isGone ? NEVER_MINUTES : DROPPED_MINUTES) * MINUTE_MS;
}

function lastPullEvent(events: k8s.CoreV1Event[]): k8s.CoreV1Event | undefined {
  const at = (e: k8s.CoreV1Event) =>
    new Date(e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp ?? 0).getTime();
  return events
    .filter((e) => PULL_EVENTS.has(e.reason ?? ''))
    .sort((a, b) => at(b) - at(a))[0];
}
